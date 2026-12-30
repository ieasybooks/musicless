// A new source starts at zero before it has a clock. An ad's clock belongs
// to a different video. Neither should erase the saved watch position.
export function videoTime(video) {
  if (video.readyState === 0 || video.closest(".ad-showing, .ad-interrupting")) return;
  // Metadata can arrive before YouTube restores the position. A seek to
  // zero, however, is a real rewind even while the picture is loading.
  const time = video.currentTime;
  if (video.readyState === 1 && time === 0 && !video.seeking) return;
  return time;
}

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
