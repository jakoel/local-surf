// Background script: the toolbar button opens the sidebar if it is closed and closes it if it is open.
// sidebarAction.toggle() must be called straight from the click handler (it needs the user gesture).

browser.action.onClicked.addListener(() => browser.sidebarAction.toggle());
