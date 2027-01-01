/**
 * The customer chooses the vehicle (#1454): tap one on the quote screen, unless one is chosen already.
 * Without an id: the Saloon, or the first vehicle offered when the Saloon does not fit the party.
 */
export async function chooseVehicle(page, id) {
  const offered = page.locator('[data-vehicle-category]:not([disabled])').filter({ visible: true });
  await offered.first().waitFor();
  if (await page.locator('[data-vehicle-category][aria-pressed="true"]').filter({ visible: true }).count()) return;
  const saloon = page.locator('[data-vehicle-category="saloon"]:not([disabled])').filter({ visible: true });
  const card = id ? page.locator(`[data-vehicle-category="${id}"]`).filter({ visible: true }).first()
    : (await saloon.count()) ? saloon.first() : offered.first();
  // The page glides to the results after the price button. A customer taps once it has stopped; so does this.
  for (let still = 0, last = null, waited = 0; still < 4 && waited < 50; waited += 1) {
    const at = JSON.stringify(await card.boundingBox());
    still = at === last ? still + 1 : 0; last = at;
    await page.waitForTimeout(100);
  }
  await card.click();
  await page.locator('[data-vehicle-category][aria-pressed="true"]').filter({ visible: true }).first().waitFor();
}
