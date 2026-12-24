// The sites besides YouTube that Musicless works on once the user allows them
// (access.js asks, background.js adds the content scripts). They have no
// player markup to rely on: their class names are generated and change often.
export const ON_SOCIAL_SITE = /(^|\.)(x|facebook)\.com$/.test(location.hostname);

// The player around a video there. Its controls and the layer that takes
// clicks lie over the video in a wrapper of the same size a few levels up, so
// the player is the outermost element that still has the size of `node`.
// (Elements of no height in between hold only positioned children.)
export function wholePlayer(node) {
  const box = node.getBoundingClientRect();
  const near = (a, b) => Math.abs(a - b) <= 2;
  let player = node;
  for (let at = node.parentElement; at && at !== document.body; at = at.parentElement) {
    const rect = at.getBoundingClientRect();
    if (rect.width > box.width + 2 || rect.height > box.height + 2) break;
    if (near(rect.width, box.width) && near(rect.height, box.height) && near(rect.left, box.left) && near(rect.top, box.top)) player = at;
    if (at === document.fullscreenElement) break;
  }
  return player;
}

const CONTROLS = "button, a[href], [role='button'], [role='link'], [role='slider']";
const CONTROL_SIZE = 96; // larger ones are the layer that takes clicks, not a button

// How far down `box`, a corner of the player, has to go to be clear of the site's
// own buttons (Facebook has a search button in the corner of a reel).
export function clearance(player, box, own) {
  const taken = [...player.querySelectorAll(CONTROLS)].filter((control) => !own.contains(control))
    .map((control) => control.getBoundingClientRect())
    .filter(({ width, height, left, right }) => width > 0 && height > 0 && width < CONTROL_SIZE && height < CONTROL_SIZE && left < box.right && right > box.left)
    .sort((a, b) => a.top - b.top);
  let top = box.top;
  for (const control of taken) if (control.top < top + box.height && control.bottom > top) top = control.bottom + 8;
  // A column of buttons down the whole side leaves no better place.
  return top + box.height > player.getBoundingClientRect().bottom - box.height ? 0 : top - box.top;
}
