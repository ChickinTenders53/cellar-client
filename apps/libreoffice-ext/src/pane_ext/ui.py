"""LibreOffice dialogs (UNO). Built in code, so the .oxt carries no dialog XML."""

from __future__ import annotations

from typing import Any, Callable, List, Optional, Set, Tuple

import threading

import unohelper
from com.sun.star.awt import XActionListener, XAdjustmentListener, XCallback, XItemListener

from . import picker
from .controller import Ui
from .device import APPROVED, GONE, STOPPED

_PUSH_OK = 1
_PUSH_CANCEL = 2
_INFOBOX, _ERRORBOX, _QUERYBOX = 1, 3, 4  # com.sun.star.awt.MessageBoxType
_BUTTONS_OK, _BUTTONS_YES_NO = 1, 3


class UnoUi(Ui):
    def __init__(self, ctx: Any) -> None:
        self._ctx = ctx
        self._smgr = ctx.ServiceManager
        self._toolkit = self._smgr.createInstanceWithContext("com.sun.star.awt.Toolkit", ctx)

    def _frame(self) -> Any:
        desktop = self._smgr.createInstanceWithContext("com.sun.star.frame.Desktop", self._ctx)
        return desktop.ActiveFrame or desktop.CurrentFrame

    def _box(self, kind: int, buttons: int, title: str, text: str) -> int:
        frame = self._frame()
        parent = frame.ContainerWindow if frame is not None else None
        return self._toolkit.createMessageBox(parent, kind, buttons, title, text).execute()

    def info(self, title: str, text: str) -> None:
        self._box(_INFOBOX, _BUTTONS_OK, title, text)

    def error(self, title: str, text: str) -> None:
        self._box(_ERRORBOX, _BUTTONS_OK, title, text)

    def confirm(self, title: str, text: str) -> bool:
        return self._box(_QUERYBOX, _BUTTONS_YES_NO, title, text) == 2  # MessageBoxResults.YES

    def progress(self, text: str) -> Callable[[], None]:
        frame = self._frame()
        indicator = frame.createStatusIndicator() if frame is not None else None
        if indicator is not None:
            indicator.start(text, 0)
        return lambda: indicator.end() if indicator is not None else None

    def ask_connect(self, note: str, default_origin: str) -> Optional[Tuple[str, str]]:
        dm = self._smgr.createInstanceWithContext("com.sun.star.awt.UnoControlDialogModel", self._ctx)
        dm.Title, dm.Width, dm.Height = "Connect to Cellar", 280, 190

        def add(kind: str, name: str, **props: Any) -> None:
            model = dm.createInstance("com.sun.star.awt.UnoControl%sModel" % kind)
            for key, value in props.items():
                setattr(model, key, value)
            dm.insertByName(name, model)

        add("FixedText", "note", PositionX=10, PositionY=8, Width=260, Height=70, MultiLine=True, Label=note)
        add("FixedText", "originLabel", PositionX=10, PositionY=84, Width=260, Height=10, Label="Cellar address (https://...)")
        add("Edit", "origin", PositionX=10, PositionY=96, Width=260, Height=14, Text=default_origin, TabIndex=0)
        add("FixedText", "codeLabel", PositionX=10, PositionY=118, Width=260, Height=10, Label="Pairing code (Cellar Settings > LibreOffice)")
        add("Edit", "code", PositionX=10, PositionY=130, Width=260, Height=14, TabIndex=1)
        add("Button", "ok", PositionX=150, PositionY=166, Width=55, Height=16, Label="Connect", PushButtonType=_PUSH_OK, DefaultButton=True, TabIndex=2)
        add("Button", "cancel", PositionX=215, PositionY=166, Width=55, Height=16, Label="Cancel", PushButtonType=_PUSH_CANCEL, TabIndex=3)

        dialog = self._smgr.createInstanceWithContext("com.sun.star.awt.UnoControlDialog", self._ctx)
        dialog.setModel(dm)
        dialog.createPeer(self._toolkit, None)
        try:
            if dialog.execute() != 1:
                return None
            return dialog.getControl("origin").Text, dialog.getControl("code").Text
        finally:
            dialog.dispose()

    def show_safety_code(self, text: str, words: list, watch: Optional[Callable[[Any], str]] = None) -> bool:
        dm = self._smgr.createInstanceWithContext("com.sun.star.awt.UnoControlDialogModel", self._ctx)
        dm.Title, dm.Width, dm.Height = "Cellar safety code", 280, 120

        def add(kind: str, name: str, **props: Any) -> None:
            model = dm.createInstance("com.sun.star.awt.UnoControl%sModel" % kind)
            for key, value in props.items():
                setattr(model, key, value)
            dm.insertByName(name, model)

        add("FixedText", "note", PositionX=10, PositionY=8, Width=260, Height=30, MultiLine=True, Label=text)
        add("Edit", "words", PositionX=10, PositionY=44, Width=260, Height=30, MultiLine=True, ReadOnly=True, Text=" ".join(words), TabIndex=0)
        add("Button", "ok", PositionX=150, PositionY=96, Width=55, Height=16, Label="Check again", PushButtonType=_PUSH_OK, DefaultButton=True, TabIndex=1)
        add("Button", "cancel", PositionX=215, PositionY=96, Width=55, Height=16, Label="Cancel", PushButtonType=_PUSH_CANCEL, TabIndex=2)
        dialog = self._smgr.createInstanceWithContext("com.sun.star.awt.UnoControlDialog", self._ctx)
        dialog.setModel(dm)
        dialog.createPeer(self._toolkit, None)
        stop = threading.Event()
        worker = None
        if watch is not None:
            worker = threading.Thread(target=self._watch, args=(watch, stop, dialog, dm), daemon=True)
            worker.start()
        try:
            return dialog.execute() == 1
        finally:
            stop.set()  # the watcher never touches the dialog after this: its callbacks check `stop` on the UI thread
            dialog.dispose()

    def _watch(self, watch: Callable[[Any], str], stop: Any, dialog: Any, dm: Any) -> None:
        """Runs off the UI thread: only the network poll happens here. The dialog is touched through AsyncCallback,
        which LibreOffice runs on the main thread."""
        try:
            outcome = watch(stop)
        except Exception:
            outcome = "failed"
        if stop.is_set() or outcome == STOPPED:
            return

        def apply() -> None:
            if stop.is_set():
                return  # the dialog is already closed
            if outcome == APPROVED:
                dialog.endDialog(1)  # same as Check again: the controller runs the normal unlock
                return
            dm.getByName("words").Text = ""
            dm.getByName("note").Label = (
                "This request is no longer waiting for approval (it was rejected, expired or replaced)." if outcome == GONE
                else "Cellar could not be checked for approval any more.") + " Press Check again to continue, or Cancel."

        callback = self._smgr.createInstanceWithContext("com.sun.star.awt.AsyncCallback", self._ctx)
        callback.addCallback(_Call(apply), None)

    def pick_accounts(self, groups: list, selected: Set[str]) -> Optional[Set[str]]:
        """The nested picker: a tri-state checkbox per connection, its accounts indented below, groups collapsible
        with a button (Tab reaches it, Space presses it). A scroll bar pages through long lists."""
        picked = Picker(self, groups, selected)
        return picked.run()


class _Call(unohelper.Base, XCallback):
    def __init__(self, fn: Callable[[], None]) -> None:
        self._fn = fn

    def notify(self, data: Any) -> None:
        self._fn()


_ROW = 14
_VISIBLE = 16
_X_GROUP, _X_ACCOUNT = 24, 40
_STATE = {picker.NONE: 0, picker.ALL: 1, picker.MIXED: 2}


class Picker:
    def __init__(self, ui: UnoUi, groups: list, selected: Set[str]) -> None:
        self._ui = ui
        self._groups = groups
        self._selected = set(selected)
        self._open = [True] * len(groups)
        self._busy = False
        self._offset = 0
        self._keep: List[Any] = []  # listeners must outlive the dialog's use of them

    # Layout: the flat list of visible rows, ("g", i) or ("a", i, j).
    def _rows(self) -> list:
        rows: list = []
        for i, g in enumerate(self._groups):
            rows.append(("g", i))
            if self._open[i]:
                rows.extend(("a", i, j) for j in range(len(g["accounts"])))
        return rows

    def run(self) -> Optional[Set[str]]:
        ui = self._ui
        dm = ui._smgr.createInstanceWithContext("com.sun.star.awt.UnoControlDialogModel", ui._ctx)
        dm.Title, dm.Width, dm.Height = "Cellar accounts", 300, 8 + _VISIBLE * _ROW + 40

        def add(kind: str, name: str, **props: Any) -> None:
            model = dm.createInstance("com.sun.star.awt.UnoControl%sModel" % kind)
            for key, value in props.items():
                setattr(model, key, value)
            dm.insertByName(name, model)

        top = 8
        tab = 0
        for i, g in enumerate(self._groups):
            add("Button", "t%d" % i, PositionX=10, PositionY=top, Width=12, Height=_ROW - 2, Label="\u25be", HelpText="Show or hide the accounts of %s" % g["institution"], TabIndex=tab, Tabstop=True)
            add("CheckBox", "g%d" % i, PositionX=_X_GROUP, PositionY=top, Width=250, Height=_ROW - 2, TriState=True, Label=picker.group_heading(g, self._selected), TabIndex=tab + 1)
            tab += 2
            for j, a in enumerate(g["accounts"]):
                add("CheckBox", "a%d_%d" % (i, j), PositionX=_X_ACCOUNT, PositionY=top, Width=234, Height=_ROW - 2, Label=a["label"], TabIndex=tab)
                tab += 1
        add("ScrollBar", "scroll", PositionX=282, PositionY=8, Width=10, Height=_VISIBLE * _ROW, Orientation=1, ScrollValueMin=0, ScrollValueMax=0, BlockIncrement=_VISIBLE, LineIncrement=1, Border=0)
        add("Button", "ok", PositionX=180, PositionY=8 + _VISIBLE * _ROW + 14, Width=55, Height=16, Label="Save", PushButtonType=_PUSH_OK, DefaultButton=True, TabIndex=tab)
        add("Button", "cancel", PositionX=240, PositionY=8 + _VISIBLE * _ROW + 14, Width=50, Height=16, Label="Cancel", PushButtonType=_PUSH_CANCEL, TabIndex=tab + 1)

        dialog = ui._smgr.createInstanceWithContext("com.sun.star.awt.UnoControlDialog", ui._ctx)
        dialog.setModel(dm)
        self._dialog, self._dm = dialog, dm
        for i, g in enumerate(self._groups):
            self._listen_button(dialog.getControl("t%d" % i), i)
            self._listen_group(dialog.getControl("g%d" % i), i)
            for j, a in enumerate(g["accounts"]):
                self._listen_account(dialog.getControl("a%d_%d" % (i, j)), a["id"])
        self._listen_scroll(dialog.getControl("scroll"))
        self._layout()
        dialog.createPeer(ui._toolkit, None)
        try:
            return set(self._selected) if dialog.execute() == 1 else None
        finally:
            dialog.dispose()

    def _layout(self) -> None:
        rows = self._rows()
        scroll_max = max(0, len(rows) - _VISIBLE)
        self._offset = min(self._offset, scroll_max)
        smodel = self._dm.getByName("scroll")
        smodel.ScrollValueMax = scroll_max + _VISIBLE
        smodel.VisibleSize = _VISIBLE
        smodel.ScrollValue = self._offset
        self._dialog.getControl("scroll").setVisible(scroll_max > 0)
        placed = {}
        for index, row in enumerate(rows):
            placed[row] = index - self._offset
        self._busy = True
        try:
            for i, g in enumerate(self._groups):
                self._place("g%d" % i, placed.get(("g", i)))
                self._place("t%d" % i, placed.get(("g", i)))
                gm = self._dm.getByName("g%d" % i)
                gm.Label = picker.group_heading(g, self._selected)
                gm.State = _STATE[picker.group_state(g, self._selected)]
                self._dm.getByName("t%d" % i).Label = "\u25be" if self._open[i] else "\u25b8"
                for j, a in enumerate(g["accounts"]):
                    name = "a%d_%d" % (i, j)
                    self._place(name, placed.get(("a", i, j)))
                    self._dm.getByName(name).State = 1 if a["id"] in self._selected else 0
        finally:
            self._busy = False

    def _place(self, name: str, slot: Optional[int]) -> None:
        visible = slot is not None and 0 <= slot < _VISIBLE
        if visible:
            self._dm.getByName(name).PositionY = 8 + slot * _ROW
        self._dialog.getControl(name).setVisible(visible)

    def _listen_group(self, control: Any, i: int) -> None:
        def changed() -> None:
            if not self._busy:
                self._selected = picker.toggle_group(self._groups[i], self._selected)
                self._layout()

        self._add_item(control, changed)

    def _listen_account(self, control: Any, account_id: str) -> None:
        def changed() -> None:
            if not self._busy:
                self._selected = picker.toggle_account(account_id, self._selected)
                self._layout()

        self._add_item(control, changed)

    def _listen_button(self, control: Any, i: int) -> None:
        def pressed() -> None:
            self._open[i] = not self._open[i]
            self._layout()

        listener = _Action(pressed)
        self._keep.append(listener)
        control.addActionListener(listener)

    def _listen_scroll(self, control: Any) -> None:
        def moved(value: int) -> None:
            self._offset = value
            self._layout()

        listener = _Adjust(moved)
        self._keep.append(listener)
        control.addAdjustmentListener(listener)

    def _add_item(self, control: Any, callback: Callable[[], None]) -> None:
        listener = _Item(callback)
        self._keep.append(listener)
        control.addItemListener(listener)


class _Item(unohelper.Base, XItemListener):
    def __init__(self, callback: Callable[[], None]) -> None:
        self._callback = callback

    def itemStateChanged(self, event: Any) -> None:
        self._callback()

    def disposing(self, event: Any) -> None:
        pass


class _Action(unohelper.Base, XActionListener):
    def __init__(self, callback: Callable[[], None]) -> None:
        self._callback = callback

    def actionPerformed(self, event: Any) -> None:
        self._callback()

    def disposing(self, event: Any) -> None:
        pass


class _Adjust(unohelper.Base, XAdjustmentListener):
    def __init__(self, callback: Callable[[int], None]) -> None:
        self._callback = callback

    def adjustmentValueChanged(self, event: Any) -> None:
        self._callback(int(event.Value))

    def disposing(self, event: Any) -> None:
        pass
