/**
 * Content for the Belfast → Dublin city (not airport) private transfer page.
 * It reads Belfast to Dublin throughout: Dublin → Belfast has had its own page since 16 Nov 2026,
 * so this one points there instead of covering both directions (owner, 26 Dec 2026).
 */
export const DUBLIN_CITY_TRANSFER_PATH = "/transfers/belfast-to-dublin-city/";

export const DUBLIN_CITY_TRANSFER_PAGE = {
  title: "Belfast to Dublin Taxi & Private Transfer – Door to Door",
  h1: "Belfast to Dublin City Taxi",
  description:
    "Pre-booked taxi transfer from Belfast to Dublin city, door to door to your hotel, home or office. Fixed price agreed before you pay. Returns available.",
  eyebrow: "Belfast → Dublin city · Private taxi",
  intro:
    "Travel from Belfast to Dublin city in one pre-booked private car, door to door. We collect you from your Belfast home, hotel or office and take you to the Dublin address you need, whether that is a hotel, an office, a venue or a family home. Your price is fixed and agreed before you pay, with no meter running and no change of bus or train on the way. Coming back the same day or later in the week? Choose Return on the quote form and book both journeys together.",
  heroHighlights: [
    "Collected from your Belfast address",
    "Fixed price agreed before you pay",
    "Pre-booked local NI driver",
  ],
  journeyTitle: "One car from your door to theirs",
  journeyText:
    "Getting between Belfast and Dublin by coach or train usually means getting to a station first, then finding a taxi at the other end with your luggage. A private transfer takes you from one address to the other in the same car. It suits city breaks, concerts and matches, business meetings, family visits and anyone travelling with heavy bags, children or a group.",
  belfastToDublinTitle: "Belfast to Dublin city",
  belfastToDublinText:
    "We collect from your exact Belfast address: a city-centre hotel, an office, a home in south or north Belfast, or Belfast Grand Central Station. Enter the full Dublin drop-off address or Eircode so the quote covers the right journey. A hotel on St Stephen's Green, an office in the Docklands and the Aviva Stadium or 3Arena are all different drop-off points.",
  dublinToBelfastTitle: "Dublin city to Belfast",
  dublinToBelfastText:
    "Starting in Dublin, or booking only the journey home? That journey has its own page, with pickups from Dublin hotels, homes, offices and venues. If you are travelling both ways, choose Return on the quote form on this page instead.",
  timeTitle: "How long does it take?",
  timeText:
    "Belfast to Dublin city is usually around two hours on the A1/M1, depending on the exact addresses, the time of day and traffic in Dublin. The quote shows a mapped estimate for your journey. If you have a show, match, meeting or onward connection, tell us the time you need to be there and we will plan the pickup with a sensible buffer.",
  extraSections: [
    {
      title: "Hotels and home addresses",
      text: "Enter the hotel's full name, or the street address with an Eircode for a home. Dublin hotels can share similar names, so check the suggestion matches your booking. If the street is pedestrianised or has restricted access, tell us and we will agree the nearest lawful drop-off point.",
    },
    {
      title: "Business meetings in Dublin",
      text: "One car takes you from your Belfast office or home to the meeting, with the fare agreed before you travel. Give us the time you need to be there rather than only the time you want to leave, so the pickup allows for city traffic. Choose Return if you are coming back the same day.",
    },
    {
      title: "Concerts, matches and events",
      text: "For the 3Arena, Aviva Stadium or Croke Park, plan to arrive well before the start, because roads around the venues can be busy or closed. If you are coming home the same night, book the return in advance and we will agree a meeting point with you before the day.",
    },
  ],
  quoteText:
    "Enter your pickup and drop-off addresses, travel date and time, and the number of passengers and suitcases. Where an instant fare is shown you can book and pay online in minutes. Otherwise send the request and we confirm a fixed price and availability before you pay.",
  faqs: [
    {
      question: "How much is a taxi from Belfast to Dublin city?",
      answer:
        "The price depends on the exact pickup and drop-off addresses, the vehicle and the journey time. Enter both addresses in the quote form, with your date and time of travel, passengers and suitcases, to see your fixed price. The price is for the car, not per passenger, and it is agreed before you pay.",
    },
    {
      question: "Can you collect me in Dublin and take me to Belfast?",
      answer:
        "Yes. Our Dublin to Belfast taxi page is set up for that journey. You can also book it here: enter your Dublin hotel, home or office as the pickup and your Belfast address as the drop-off, with your travel date, time, passengers and suitcases. The fixed price is agreed before you book.",
    },
    {
      question: "How long is the journey between Belfast and Dublin?",
      answer:
        "Usually around two hours, depending on where you start and finish and on traffic, especially in Dublin city. Allow extra time if you need to arrive for a fixed start time.",
    },
    {
      question: "Is waiting time included?",
      answer:
        "Yes. City pickups include 10 minutes' complimentary waiting from the booked pickup time. If you are collecting from an event or a busy venue, tell us when booking and we will agree the best pickup point.",
    },
    {
      question: "Can I book a return journey?",
      answer:
        "Yes. Choose Return and enter the details for both journeys, for example to Dublin for a concert and back to Belfast the same night.",
    },
    {
      question: "What if my plans change?",
      answer:
        "You can cancel up to 24 hours before your pickup for a full refund. Contact us as early as possible if your times change and we will do our best to move the booking.",
    },
    {
      question: "Which vehicle should I choose?",
      answer:
        "Enter everyone travelling and every suitcase before choosing a vehicle. A Saloon suits up to four passengers with standard luggage, an Estate gives extra boot space, and an 8-Seater Minibus is offered for larger groups when available.",
    },
  ],
} as const;
