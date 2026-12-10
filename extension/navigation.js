// The page's address to load again: a YouTube watch page keeps its position.
function positionUrl(time) {
  if (!/^(www|m)\.youtube\.com$/.test(location.hostname) || location.pathname !== "/watch" || !(time >= 1)) return null;
  const url = new URL(location.href);
  url.searchParams.set("t", `${Math.floor(time)}s`);
  return url.href;
}

// Reload the page; a YouTube watch page keeps its position.
export function reloadPage(time) {
  const url = positionUrl(time);
  if (url) location.replace(url);
  else location.reload();
}

// Safari: asks the background page to load this page again in its tab
// (background.js), which takes it out of Enhanced Security mode as a tap on
// Reload page does. Answers whether it will.
export function leaveEnhancedSecurity(time) {
  const url = positionUrl(time) ?? location.href;
  return Promise.resolve()
    .then(() => chrome.runtime.sendMessage({ type: "leave-enhanced-security", url }))
    .then((answer) => answer === true, () => false);
}
