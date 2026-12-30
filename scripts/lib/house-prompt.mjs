/** The house-number prompt under the pickup box, and everything it must not lie over. */
export function housePrompt() {
  // Drawn on screen: not hidden, and not inside one of the 1px clipped boxes that keep a label for screen readers only.
  const rect = (el) => {
    if (!el || el.getClientRects().length === 0 || getComputedStyle(el).visibility === 'hidden') return null;
    for (let box = el; box && box !== document.body; box = box.parentElement) {
      const size = box.getBoundingClientRect();
      if (getComputedStyle(box).overflow !== 'visible' && (size.width <= 2 || size.height <= 2)) return null;
    }
    return el.getBoundingClientRect();
  };
  const house = document.getElementById('pickup-house');
  const prompt = house.parentElement;
  const box = document.getElementById('pickup').parentElement.parentElement;
  const label = prompt.querySelector('label');
  const help = prompt.querySelector('p');
  // The page holds a phone and a desktop copy of the journey type: take the one that is drawn.
  const journeyType = [...document.querySelectorAll('[data-d3-home-segment], [role="group"][aria-label="Journey type"]')].find((el) => rect(el));
  const below = { 'drop-off box': document.getElementById('dropoff'), 'drop-off label': document.querySelector('label[for="dropoff"]'), 'One way / Return': journeyType };
  let surface = prompt;
  while (surface.parentElement && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement;
  return {
    box: rect(box) && { top: rect(box).top, bottom: rect(box).bottom },
    parts: { label: rect(label)?.bottom, 'house number box': rect(house)?.bottom, 'help line': rect(help)?.bottom },
    below: Object.fromEntries(Object.entries(below).map(([what, el]) => [what, rect(el)?.top ?? null])),
    // The swap button, if it is drawn: where it starts.
    swapTop: [...document.querySelectorAll('#quote [data-d2-swap], #quote [data-desktop-swap]')].map(rect).find(Boolean)?.top ?? null,
    labelColour: getComputedStyle(label).color,
    helpColour: getComputedStyle(help).color,
    helpText: help.textContent.trim(),
    surface: getComputedStyle(surface).backgroundColor,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

/**
 * Waits until the prompt has opened and stopped growing. It is always on the page, folded shut, so waiting for its
 * box to be "visible" is not enough: the postcode lookup may still be on its way. If it never opens, housePrompt
 * then finds nothing drawn and the check that asked fails.
 */
export async function housePromptOpen(page) {
  await page.waitForFunction(() => {
    const help = document.getElementById('pickup-house').parentElement.querySelector('p').getBoundingClientRect();
    const box = document.getElementById('pickup').parentElement.parentElement.getBoundingClientRect();
    return help.height > 0 && box.bottom >= help.bottom;
  }, null, { timeout: 10000 }).catch(() => {});
  await page.evaluate(async () => {
    const box = document.getElementById('pickup').parentElement.parentElement;
    for (let frames = 0, same = 0, last = -1; same < 4 && frames < 240; frames++) {
      await new Promise(requestAnimationFrame);
      const { height } = box.getBoundingClientRect();
      same = Math.abs(height - last) < 0.01 ? same + 1 : 0;
      last = height;
    }
  });
}
