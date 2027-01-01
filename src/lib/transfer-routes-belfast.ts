import type { TransferRouteContent } from "@/lib/town-transfer-types";

const TRAFFIC =
  "Journey times are approximate and can vary depending on traffic and time of day.";

/**
 * Existing Belfast outbound URLs only. Do not add a Belfast location hub,
 * and do not rename these slugs. Dublin keeps the airport canonical.
 */
export const TRANSFER_ROUTE_BELFAST: TransferRouteContent[] = [
  {
    slug: "belfast-to-belfast-international",
    townSlug: "belfast",
    airportCode: "BFS",
    title: "Belfast to Belfast International Airport Taxi",
    h1: "Belfast to Belfast International Airport Taxi",
    metaDescription:
      "Private taxi from Belfast to Belfast International at Aldergrove. Pre-book the M2 and A57 journey, including early flights and a return collection.",
    intro:
      "Belfast to Belfast International Airport is the Aldergrove journey from the city itself: hotels around the city centre, offices, south Belfast and the Titanic Quarter, rather than a suburban pickup further along the motorway. My Airport Taxi NI pre-books that door-to-door run so an early long-haul or holiday departure is not left to a car that still has to reach you through the morning peak. The quote box on this page already has Belfast International selected. Enter the Belfast street or hotel, your travel date, time, passengers and suitcases, and the calculator returns your fixed price. Most city departures use the M2 and then the A57 towards Aldergrove. The airport guide already describes this as around 30 minutes from Belfast city centre in normal traffic; the quote tool maps the time from the address you enter, because a Titanic Quarter hotel is not the same start as a south Belfast street. Express Drop-Off and the applicable airport access charge are included in your fixed fare. If you are flying back into Aldergrove, add a return or book the inbound on its own and share the flight number so the collection can be adjusted where we can monitor the arrival.",
    journeyInfo: `Belfast to Belfast International usually leaves the city on the M2, then takes the A57 to Aldergrove. The airport guide describes this as around 30 minutes from Belfast city centre in normal traffic. ${TRAFFIC}`,
    goingToAirport:
      "We collect from your Belfast hotel, home or office and drive you to Belfast International. Book ahead of check-in, especially for an early long-haul departure when the M2 is already busy. Express Drop-Off and the applicable airport access charge are included in your fixed fare.",
    fromAirport:
      "Travelling from Belfast International to Belfast is booked as a return or a one-way inbound. Share the flight number so we can monitor the arrival where possible and adjust the planned collection. After you clear arrivals, use the private-hire pickup point confirmed in the booking. Airport pickups include up to 60 minutes complimentary waiting.",
    whyBookIntro:
      "This page is the Belfast city departure to Aldergrove: a reserved car for the M2 and A57 run, with the fare confirmed before you pay.",
    localAreasText:
      "City-centre hotels, business districts, south Belfast and the Titanic Quarter are the usual starts. Enter the full street or hotel name. A Titanic Quarter collection joins the M2 later than a city-centre address, so the quote should use that pin.",
    faqs: [
      {
        question: "How much is a taxi from Belfast to Belfast International Airport?",
        answer:
          "The quote box on this page already has Belfast International selected. Enter the Belfast hotel or street with your travel date, time, passengers and suitcases. A Titanic Quarter pin is not the same start as south Belfast, so we do not publish one city fare for Aldergrove.",
      },
      {
        question: "How long does Belfast to Belfast International take?",
        answer:
          "The airport guide describes Belfast International as around 30 minutes from Belfast city centre in normal traffic. Most city departures use the M2 and then the A57. The quote tool maps the time from the address you enter. Journey times are approximate and can vary depending on traffic and time of day.",
      },
      {
        question: "Can I book an early-morning taxi from Belfast to Aldergrove?",
        answer:
          "Yes. The quote form accepts overnight and early pickups. A reserved car matters when you still have to join the M2 before a long-haul check-in.",
      },
      {
        question: "Which drop-off do you use at Belfast International?",
        answer:
          "Express Drop-Off and the applicable airport access charge are included in your fixed fare.",
      },
      {
        question: "What if I have several suitcases for a holiday flight?",
        answer:
          "Enter the suitcase count on the quote form so the booking matches the vehicle offered. Saloon and Estate carry up to 4 passengers; Business Class carries up to 3 passengers; an 8-Seater Minibus is available when offered in the quote. Enter all passengers and luggage before choosing your vehicle.",
      },
      {
        question: "Can I book a return collection at Belfast International?",
        answer:
          "Yes. Choose Return on the quote form, or book the inbound on its own. Share the flight number so we can monitor the arrival where possible. Airport pickups include up to 60 minutes complimentary waiting.",
      },
    ],
  },
  {
    slug: "belfast-to-belfast-city",
    townSlug: "belfast",
    airportCode: "BHD",
    title: "Belfast to Belfast City Airport Taxi",
    h1: "Belfast to Belfast City Airport Taxi",
    metaDescription:
      "Private taxi from Belfast to George Best Belfast City Airport. A short Sydenham journey for city and business flights, with a return collection.",
    intro:
      "George Best Belfast City Airport sits on the Sydenham side of Belfast, close to the city centre and the Titanic Quarter, rather than out at Aldergrove. This page is only for that shorter City Airport journey. My Airport Taxi NI pre-books it from city-centre hotels, offices, south Belfast and the Titanic Quarter so a morning short-haul or business flight has a car reserved. Belfast City Airport is already selected in the quote box. Enter the hotel or street, your travel date, time, passengers and suitcases, and you see the fixed price for that pickup. The usual line is the A2 and the Sydenham Bypass, not the M2 towards the International airport. The airport guide describes City Airport as around 15 minutes from Belfast city centre in normal traffic; the quote tool still maps your address, because a Titanic Quarter hotel is a different start from a south Belfast street. Express Drop-Off and the applicable airport access charge are included in your fixed fare. If you are landing back at City Airport, book the return or a one-way collection and give us the flight number so the planned pickup can move where we are able to monitor the arrival.",
    journeyInfo: `Belfast to George Best Belfast City Airport is the short Sydenham run, usually via the A2 and the Sydenham Bypass, not the M2 out to Aldergrove. The airport guide describes it as around 15 minutes from Belfast city centre in normal traffic. ${TRAFFIC}`,
    goingToAirport:
      "Door-to-door from your Belfast address to City Airport, booked so the drop-off sits ahead of a short-haul or business check-in. Morning traffic on the Sydenham Bypass is the reason to leave a buffer even though the airport is close to the city. Express Drop-Off and the applicable airport access charge are included in your fixed fare.",
    fromAirport:
      "Travelling from Belfast City Airport back to a Belfast hotel or home is a return or a one-way inbound. Share the flight number so we can adjust the planned collection where monitoring is possible. Use the private-hire pickup point in your confirmation. Complimentary waiting on airport pickups is up to 60 minutes.",
    whyBookIntro:
      "City Airport from Belfast is a short booked run via Sydenham. It is not the Aldergrove page, and it is not a car taken from the rank outside the terminal.",
    localAreasText:
      "Titanic Quarter hotels are the closest common start, and Cathedral Quarter stays are a frequent City Airport collection. City-centre offices and south Belfast addresses are collected too. Name the hotel or the street.",
    faqs: [
      {
        question: "How much is a taxi from Belfast to Belfast City Airport?",
        answer:
          "The quote box already has George Best Belfast City Airport selected. Enter the city hotel or street, your travel date, time, passengers and suitcases. We do not publish one Belfast fare, because a Titanic Quarter collection is a different pin from south Belfast or a city-centre office.",
      },
      {
        question: "How long does Belfast to Belfast City Airport take?",
        answer:
          "The airport guide describes City Airport as around 15 minutes from Belfast city centre in normal traffic, usually via the A2 and Sydenham Bypass. The quote tool maps the time from your address. Journey times are approximate and can vary depending on traffic and time of day.",
      },
      {
        question: "Is this the right page if I am flying from Aldergrove?",
        answer:
          "No. This page is only for George Best Belfast City Airport at Sydenham. Belfast International has its own Belfast transfer page, linked below with the other airports from the city.",
      },
      {
        question: "Can you collect me at City Airport for a Belfast hotel?",
        answer:
          "Yes. Add a return or book the inbound on its own, and name the hotel. Share the flight number so the planned collection can move with the landing where we can monitor the flight. Airport pickups include up to 60 minutes complimentary waiting.",
      },
      {
        question: "Should I book ahead for a morning business flight?",
        answer:
          "Yes. A short-haul departure still needs a car reserved before the Sydenham Bypass fills. Complete the quote on this page with your address, travel date, time, passengers and suitcases, and pay online where an instant fare is shown.",
      },
    ],
  },
  {
    slug: "belfast-to-dublin-airport",
    legacySlugs: ["belfast-to-dublin"],
    townSlug: "belfast",
    airportCode: "DUB",
    title: "Belfast to Dublin Airport Taxi & Transfer – Fixed Price",
    h1: "Belfast to Dublin Airport Taxi & Private Transfer",
    metaDescription:
      "Pre-booked taxi transfer from your Belfast door to Dublin Airport in around two hours. Fixed price, M1 tolls included. Business Class available.",
    intro:
      "Flying from Dublin Airport? Pre-book a private taxi with My Airport Taxi NI and we collect you from your Belfast home, hotel or office and drive you straight to Dublin Airport, door to door. No coach to catch with your bags and no long-stay parking to pay for. The journey is usually around two hours on the A1 and M1, and the price is fixed and agreed before you pay, with M1 tolls included. Enter your Belfast address, travel date, time, passengers and suitcases in the quote box above to see your price, then book and pay securely online. For early flights we regularly collect overnight, and we plan your pickup with a sensible buffer before check-in. Travelling for business or want something more comfortable? Choose Business Class for a premium car. Coming back to Belfast? Add the return on the same form and book both journeys together. On the way home, your driver meets you in Arrivals at Dublin Airport and tracks your flight.",
    journeyInfo: `Belfast to Dublin Airport takes around two hours in normal traffic, via the A1 and M1. M1 tolls are included in your fare. ${TRAFFIC}`,
    goingToAirport:
      "We collect you at your Belfast door and drive you straight to your terminal at Dublin Airport. Terminal 1 and Terminal 2 have separate drop-offs, so check which one your airline uses. For early flights we collect overnight and plan your pickup with time to spare before check-in. M1 tolls are included.",
    fromAirport:
      "Coming back? Add the return on the same quote, or use our Dublin Airport to Belfast page. Give us your flight number and your driver meets you in Arrivals, tracks your flight and waits up to 60 minutes free of charge.",
    whyBookIntro:
      "One fixed price for the whole cross-border trip, M1 tolls included, confirmed before you pay.",
    localAreasText:
      "Anywhere in Belfast: city-centre hotels and offices, the Titanic Quarter, and homes in north, south, east and west Belfast. Enter your full address so the price covers the right pickup.",
    comparison: {
      title: "Private transfer, coach or train to Dublin Airport?",
      options: [
        {
          name: "Coach",
          text: "Direct coaches run from Belfast city centre to both Dublin Airport terminals. You buy a seat, travel to their timetable and make your own way to the coach stop with your bags. Coach fares are per person, while a private transfer is priced for the whole vehicle.",
        },
        {
          name: "Train",
          text: "Trains run from Belfast Grand Central Station to Dublin Connolly in the city centre, not to the airport, so you still need a bus or taxi across Dublin to reach your terminal.",
        },
        {
          name: "Private transfer",
          text: "One vehicle for your party only, collected from your Belfast door at the time you choose and driven straight to your terminal. The fixed price covers the whole vehicle, with M1 tolls included, which is useful when a family or group compares door-to-door costs. It also suits early flights and heavy luggage.",
        },
      ],
    },
    faqs: [
      {
        question: "Can I get a taxi from Belfast to Dublin Airport?",
        answer:
          "Yes. Pre-book a private taxi on this page and we collect you from your Belfast address and drive you straight to Dublin Airport, door to door. It usually takes around two hours, the price is fixed before you pay, and M1 tolls are included.",
      },
      {
        question: "How is a private transfer to Dublin Airport different from the coach?",
        answer:
          "A coach sells individual seats on a fixed timetable between its own stops. A private transfer is your own vehicle and driver, booked for the time you choose, collecting you from your Belfast address and taking you straight to your terminal.",
      },
      {
        question: "How much is a taxi from Belfast to Dublin Airport?",
        answer:
          "Your fixed price includes M1 tolls. Enter your Belfast address in the quote box at the top of this page, plus your travel date, time, passenger numbers and suitcases, and you'll see your exact fixed price straight away. The price depends on where we collect you and when you travel.",
      },
      {
        question: "How long does Belfast to Dublin Airport take?",
        answer:
          "Around two hours in normal traffic, via the A1 and M1. The quote shows the time from your address. Traffic and time of day can add to it.",
      },
      {
        question: "Are M1 tolls included from Belfast to Dublin Airport?",
        answer:
          "Yes. M1 tolls are included in the price you see.",
      },
      {
        question: "Can I book an early Belfast pickup for a Dublin departure?",
        answer:
          "Yes. We regularly collect overnight for early flights. Allow plenty of time for check-in, as the journey is around two hours.",
      },
      {
        question: "Which Dublin terminal should I name?",
        answer:
          "Tell us your terminal if you know it and we'll drop you there. If you've booked a return, your terminal and flight number let your driver meet you in the right Arrivals hall.",
      },
      {
        question: "Can I add the journey back from Dublin Airport to Belfast?",
        answer:
          "Yes. Choose Return on the quote form.",
      },
    ],
  },
  {
    slug: "belfast-to-city-of-derry",
    townSlug: "belfast",
    airportCode: "LDY",
    title: "Belfast to City of Derry Airport Taxi",
    h1: "Belfast to City of Derry Airport Taxi",
    metaDescription:
      "Private taxi from Belfast to City of Derry Airport at Eglinton. A longer inter-city transfer from Belfast, with a return collection.",
    intro:
      "Belfast to City of Derry Airport is a longer inter-city transfer to Eglinton. It is not a short hop across Belfast, and it is not a local taxi from Derry city centre to the terminal. My Airport Taxi NI runs this route for passengers leaving the greater Belfast area — city-centre hotels, business districts, south Belfast and the Titanic Quarter — when the ticket is from City of Derry Airport rather than Aldergrove or City Airport. The quote box already has City of Derry Airport selected. Enter the Belfast address, your travel date, time, passengers and suitcases, and the calculator returns the fixed price and the mapped time. We do not publish a single Belfast to Eglinton duration, because the start pin and the time of day change the run. Book it ahead of check-in and treat it as a full journey, especially for an early departure to the north-west. If you are landing at Eglinton and coming back to Belfast, add a return or book the inbound collection and share the flight number so we can monitor the arrival where possible.",
    journeyInfo: `Belfast to City of Derry Airport is a longer inter-city transfer to Eglinton, for passengers leaving the greater Belfast area. We do not publish a single journey time. ${TRAFFIC}`,
    goingToAirport:
      "We collect from your Belfast address and drive you to City of Derry Airport. Book it ahead of check-in as a full journey, particularly for an early departure. The quote tool shows the mapped time once you enter the street.",
    fromAirport:
      "Travelling from City of Derry Airport to Belfast is booked as a return or a one-way inbound. Share the flight number so we can monitor the arrival where possible. After landing, use the private-hire pickup point confirmed in the booking. Airport pickups include up to 60 minutes complimentary waiting.",
    whyBookIntro:
      "This page is the Belfast departure to Eglinton: an inter-city booking, not a local Derry airport hop.",
    localAreasText:
      "Belfast city-centre hotels, business districts, south Belfast and the Titanic Quarter. The pickup on this page should be in the greater Belfast area. Enter the full street so the quote uses that start.",
    faqs: [
      {
        question: "How much is a taxi from Belfast to City of Derry Airport?",
        answer:
          "The quote box already has City of Derry Airport selected. Enter the Belfast hotel or street, your travel date, time, passengers and suitcases. This is an inter-city fare to Eglinton, not a local Derry price, and we do not publish one figure for every Belfast start.",
      },
      {
        question: "How long does Belfast to City of Derry Airport take?",
        answer:
          "This is a longer inter-city transfer between Belfast and City of Derry Airport at Eglinton. We do not publish a single duration. The quote tool maps the time from the address you enter. Journey times are approximate and can vary depending on traffic and time of day.",
      },
      {
        question: "Is this a local taxi from Derry city to the airport?",
        answer:
          "No. We specialise in transfers between City of Derry Airport and the greater Belfast area, not short local hops inside Derry. The pickup on this page should be a Belfast address.",
      },
      {
        question: "Can I book a return from City of Derry Airport to Belfast?",
        answer:
          "Yes. Choose Return on the quote form or book the inbound on its own. Share the flight number. We monitor it where possible, and airport pickups include up to 60 minutes complimentary waiting.",
      },
      {
        question: "Should I book this Belfast to Eglinton journey in advance?",
        answer:
          "Yes. Treat it as a full journey, especially for an early departure. Complete the quote on this page with your address, travel date, time, passengers and suitcases, and pay online where an instant fare is shown.",
      },
    ],
  },
];
