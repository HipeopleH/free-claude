"""MailFarm - throwaway mail domains on ddnss relayed by Forward Email into
inboxes.com, with a two-page Tkinter desktop app over the same core.

New domains use ``*.ddnss.eu``; existing ``*.dynv6.net`` registry entries stay
on the legacy dynv6 provider. Run the desktop app with ``python -m mailfarm``
(or ``dist\\MailFarm.exe``). Core networking and state live in
:mod:`mailfarm.desktop_core`; UI building blocks live in
:mod:`mailfarm.ui_widgets`.
"""

__version__ = "1.2.0"
