// Reload the page; a YouTube watch page keeps its position.
export function reloadPage(time) {
  if (/^(www|m)\.youtube\.com$/.test(location.hostname) && location.pathname === "/watch") {
    const url = new URL(location.href);
    if (time >= 1) url.searchParams.set("t", `${Math.floor(time)}s`);
    else if (time >= 0 && url.searchParams.has("t")) url.searchParams.delete("t");
    else return location.reload();
    return location.replace(url.href);
  }
  location.reload();
}
