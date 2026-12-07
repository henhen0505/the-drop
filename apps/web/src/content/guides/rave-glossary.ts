import type { Guide } from './types';

export const raveGlossary: Guide = {
  slug: 'rave-glossary',
  title: 'Rave glossary',
  summary: 'Rave and festival words, from B2B to will call.',
  category: 'reference',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Tickets and entry',
      blocks: [
        {
          kind: 'paragraph',
          text: "Words you'll see on ticket pages, event pages and at the gate.",
        },
        {
          kind: 'list',
          items: [
            'GA: general admission. The standard ticket.',
            'GA+: a middle tier at some events, with a few extras like a separate entrance or nicer restrooms.',
            'VIP: a higher tier with extras like lounges and viewing areas. Sometimes 21+.',
            'Tier: a price step. Early tiers cost less, and the price goes up as each one sells out.',
            'Presale: an early sale before the general sale, often through a newsletter or a card partner.',
            "Box office: the event's own ticket window, on site or nearby.",
            "Will call: picking up your tickets at the box office. You usually need the buyer's ID.",
            'Wristband (RFID): a fabric band with a chip inside that works as your ticket. Many festivals mail them ahead.',
            'Wristband registration: linking your wristband to your account online, if the event asks you to.',
            'Early entry: an add-on that gets you in before general admission.',
            "Doors: the time entry opens. It isn't when the headliner plays.",
            "Re-entry: leaving and coming back in. Some events allow it, others don't.",
            'Last entry: the latest time you can get in, which can be earlier than closing time.',
            'Clear-bag policy: a rule that bags must be see-through, usually with a size limit.',
            'Hydration pack: a small backpack with a built-in water bladder. Rules on them vary by event.',
            'Cashless: paying by card, phone or wristband instead of cash.',
            'Top-up: adding money to a cashless wristband.',
            'Lockers: paid storage on site, sometimes bookable ahead.',
            'Coat check: paid storage for jackets and bags, common at clubs.',
          ],
        },
      ],
    },
    {
      heading: 'Music and the night',
      blocks: [
        {
          kind: 'list',
          items: [
            'Lineup: the list of artists playing. Festivals often announce it in phases.',
            'Set times: the schedule of who plays when. Often posted only a few days before.',
            'Opener: the first artist of the night, who warms up the crowd.',
            'Headliner: the biggest name on the bill, usually on later in the night.',
            'Closing set: the last set of the night.',
            'B2B: back to back. Two or more DJs sharing one set and taking turns.',
            'Drop: the moment a track hits its biggest part, usually after a build-up.',
            'Rail: the barrier at the front of the stage.',
            'Main stage: the biggest stage at a festival.',
          ],
        },
      ],
    },
    {
      heading: 'Culture',
      blocks: [
        {
          kind: 'list',
          items: [
            'PLUR: peace, love, unity, respect. Shorthand for how ravers try to treat each other. PLURR adds responsibility.',
            'Kandi: beaded bracelets ravers make and trade. Trading is optional.',
            'Totem: a sign, flag or object on a pole that helps a group find each other in a crowd. Rules on them vary by event.',
            'Flow toys: props like hoops, poi and fans that people spin while they dance.',
            'Rave fam: the friends you go to shows with, or the scene as a whole.',
            'Silent disco: a stage where everyone listens through wireless headphones.',
            'Pre-party: meeting up with friends before the event.',
            'Afterparty: a party that starts after the main event ends.',
            'Day party: an event held during the day, often outdoors.',
          ],
        },
      ],
    },
    {
      heading: 'Help and the site',
      blocks: [
        {
          kind: 'list',
          items: [
            'Info booth: where to ask questions, look for lost friends, or ask about lost items.',
            'Medical tent: the on-site medical area. Find it on the map when you arrive.',
            'Peer-support team: staff or volunteers at some events who check on people and help them find what they need. Each event names its own team.',
            'Leave no trace: take everything you brought with you, including your trash.',
          ],
        },
      ],
    },
    {
      heading: 'Festival extras',
      blocks: [
        {
          kind: 'list',
          items: [
            'Car camping: camping next to your car, usually with its own pass.',
            "Glamping: tents or cabins that are already set up, for an extra cost, so you don't have to pitch your own.",
            "Shuttle pass: a ticket for the event's official bus to and from the site.",
          ],
        },
      ],
    },
  ],
  sources: [],
  related: ['your-first-rave', 'rave-etiquette', 'ticket-types-explained', 'your-first-festival'],
};
