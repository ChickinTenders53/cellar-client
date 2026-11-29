"""UNO component registered by META-INF/manifest.xml. The menu and toolbar items in Addons.xcu call it with
service:com.privatefinance.pane.Job?<action>."""

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import unohelper  # noqa: E402
from com.sun.star.lang import XServiceInfo  # noqa: E402
from com.sun.star.task import XJobExecutor  # noqa: E402

IMPLEMENTATION = "com.privatefinance.pane.Job"


class PaneJob(unohelper.Base, XJobExecutor, XServiceInfo):
    def __init__(self, ctx):
        self._ctx = ctx

    def trigger(self, action):
        from pane_ext.ui import UnoUi
        from pane_ext.wiring import build_controller

        ui = UnoUi(self._ctx)
        try:
            build_controller(self._ctx, _HERE, ui).run(str(action))
        except Exception:
            # Never show or log the exception text: it could carry a URL or a value.
            ui.error("Cellar", "Something went wrong. If a Refresh was running, run it again before relying on the sheets. If it keeps happening, sign out and connect again.")

    def getImplementationName(self):
        return IMPLEMENTATION

    def supportsService(self, name):
        return name == IMPLEMENTATION

    def getSupportedServiceNames(self):
        return (IMPLEMENTATION,)


g_ImplementationHelper = unohelper.ImplementationHelper()
g_ImplementationHelper.addImplementation(PaneJob, IMPLEMENTATION, (IMPLEMENTATION,))
