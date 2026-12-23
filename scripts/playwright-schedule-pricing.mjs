/**
 * Answers the page's price settings request with invented settings that ask for the pickup date and time before
 * the price. Needed by layout checks of those fields: they show only while an evening, night or weekend surcharge
 * is on, and a test must not depend on the owner's live settings. Run the check with `node --import tsx`.
 */
import { defaultOwnerPricingSettings, quoteNeedsScheduleUpFront, toPublicOwnerPricingConfig } from '../shared/owner-pricing-config';

const settings = defaultOwnerPricingSettings();
settings.night = { ...settings.night, enabled: true, surchargeRate: 0.1 };
const config = toPublicOwnerPricingConfig(settings);
if (!quoteNeedsScheduleUpFront(config)) throw new Error('The invented settings must ask for the date and time first.');

/** Same-origin requests go to the page's own server, price settings are answered here, everything else is refused. */
export async function routeWithSchedulePricing(target, base) {
  const origin = new URL(base).origin;
  await target.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/pricing/public') {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ ok: true, config }) });
    }
    return url.origin === origin ? route.continue() : route.abort();
  });
}
