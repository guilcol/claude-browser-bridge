// Clicking the icon opens the panel: Chrome's side panel, Firefox's sidebar.
if (chrome.sidePanel) chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
else chrome.action.onClicked.addListener(() => { chrome.sidebarAction.toggle(); });
