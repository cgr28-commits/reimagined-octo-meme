/** One accommodation listing. The button goes to the property's own website, never to its guest booking link. */
export default function PartnerListingCard({ name, location, type, description, website, image, example = false }: {
  name: string;
  location: string;
  type: string;
  description: string;
  website?: string;
  image: string | null;
  example?: boolean;
}) {
  const button = "mt-5 inline-flex min-h-12 w-full items-center justify-center rounded-full border-[1.5px] border-[#071c38] bg-white px-6 text-center font-extrabold text-[#071c38]";
  return (
    <article data-partner-listing={example ? "example" : "partner"} className="flex h-full min-w-0 flex-col overflow-hidden rounded-[20px] border border-[#dce3ec] bg-white shadow-[0_18px_40px_-30px_rgba(7,28,56,0.55)]">
      <div className="relative aspect-[16/9] bg-[#071c38]">
        {image ? (
          // eslint-disable-next-line @next/next/no-img-element -- static export; partner photographs come from the booking server
          <img src={image} alt={example ? "Example photograph of a hotel entrance in the evening" : `${name}, ${location}`} loading="lazy" decoding="async" className="h-full w-full object-cover" />
        ) : null}
        {example ? <div data-on-navy className="absolute left-3 top-3 rounded-lg bg-[#071c38] px-3 py-1.5 text-xs font-extrabold"><span>Illustrative example</span></div> : null}
      </div>
      <div className="flex flex-1 flex-col p-5 sm:p-6">
        <p className="text-sm font-bold text-[#18700a]">{type}</p>
        <h3 className="mt-1 text-xl font-extrabold leading-tight text-[#071c38]">{name}</h3>
        <p className="mt-1 text-[0.95rem] text-[#4a5a70]">{location}</p>
        <p className="mt-3 flex-1 leading-relaxed text-[#33445a]">{description}</p>
        {website ? (
          <a href={website} target="_blank" rel="noopener nofollow" className={`${button} hover:bg-[#eef3f8] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#2fbf4a]`}>
            Visit Website<span className="sr-only"> of {name} (opens in a new tab)</span>
          </a>
        ) : (
          <span className={button} aria-hidden="true">Visit Website</span>
        )}
      </div>
    </article>
  );
}
