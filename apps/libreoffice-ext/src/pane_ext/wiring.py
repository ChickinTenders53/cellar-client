"""Builds a Controller from a UNO component context. Kept apart from pane.py so tests can reuse it."""

from __future__ import annotations

from typing import Any, Callable, Optional

from . import VERSION
from .api import Client
from .cursor import DocumentCursors
from .controller import Controller, Ui
from .device import Enrolment
from .selection import DocumentSelection
from .store import Passwords, TokenStore, UnoPasswords
from .tlsctx import bundle_path, make_context
from .writer import CalcWriter


def state_dir(ctx: Any) -> str:
    import uno  # only available inside LibreOffice

    subst = ctx.ServiceManager.createInstanceWithContext("com.sun.star.util.PathSubstitution", ctx)
    return uno.fileUrlToSystemPath(subst.substituteVariables("$(user)/", True))


def calc_writer(ctx: Any, document: Any = None) -> Optional[Callable]:
    import uno

    desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
    doc = document or desktop.CurrentComponent
    if doc is None or not doc.supportsService("com.sun.star.sheet.SpreadsheetDocument"):
        return None
    # The number format codes in model.FORMAT_CODES are en-US codes, whatever the user's locale is.
    us = uno.createUnoStruct("com.sun.star.lang.Locale")
    us.Language, us.Country = "en", "US"
    return CalcWriter(doc, uno.createUnoStruct("com.sun.star.lang.Locale"), us)


def calc_selection(ctx: Any, document: Any = None) -> Optional[DocumentSelection]:
    desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
    doc = document or desktop.CurrentComponent
    if doc is None or not doc.supportsService("com.sun.star.sheet.SpreadsheetDocument"):
        return None
    return DocumentSelection(doc)


def calc_cursors(ctx: Any, document: Any = None) -> Optional[DocumentCursors]:
    desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
    doc = document or desktop.CurrentComponent
    if doc is None or not doc.supportsService("com.sun.star.sheet.SpreadsheetDocument"):
        return None
    return DocumentCursors(doc)


def build_controller(
    ctx: Any,
    extension_dir: str,
    ui: Ui,
    passwords: Optional[Passwords] = None,
    directory: Optional[str] = None,
    document: Any = None,
) -> Controller:
    """`passwords`, `directory` and `document` are for tests; the extension passes none of them."""
    store = TokenStore(passwords or UnoPasswords(ctx), directory or state_dir(ctx))

    def client_for(origin: str) -> Client:
        return Client(origin, VERSION, make_context(bundle_path(extension_dir)))

    def enrolment_for(origin: str) -> Enrolment:
        return Enrolment(origin, store.set_tenant_id)

    return Controller(ui, store, client_for, lambda: calc_writer(ctx, document), lambda: calc_selection(ctx, document), enrolment_for, lambda: calc_cursors(ctx, document))
