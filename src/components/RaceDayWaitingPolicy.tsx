import { RACE_DAY_WAITING_ADJUSTMENTS, RACE_DAY_WAITING_AFTER_RACES, RACE_DAY_WAITING_TEXT, RACE_DAY_WAITING_TITLE } from "../../shared/race-day-waiting";

/** The strict waiting policy, before the customer pays. Same amber notice style as the form's other notices. */
export default function RaceDayWaitingPolicy({ afterRaces = true }: { afterRaces?: boolean }) {
  return (
    <section className="rounded-xl border border-amber-300/30 bg-amber-400/10 p-4" aria-labelledby="race-day-waiting-title" data-race-day-waiting>
      <h3 id="race-day-waiting-title" className="text-base font-bold text-white">{RACE_DAY_WAITING_TITLE}</h3>
      <p className="mt-2 text-sm leading-relaxed text-white/80">{RACE_DAY_WAITING_TEXT}</p>
      {afterRaces ? <p className="mt-2 text-sm font-semibold leading-relaxed text-white">{RACE_DAY_WAITING_AFTER_RACES}</p> : null}
      <p className="mt-2 text-sm leading-relaxed text-white/80">{RACE_DAY_WAITING_ADJUSTMENTS}</p>
    </section>
  );
}
