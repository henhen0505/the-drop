import type { Guide } from './types';

export const yourFirstRave: Guide = {
  slug: 'your-first-rave',
  title: 'Your first rave',
  summary: 'What a club night or rave is really like, from the door to the last song.',
  category: 'before',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Club night, rave or festival?',
      blocks: [
        { kind: 'paragraph', text: "People use these words loosely. Here's the rough difference." },
        {
          kind: 'list',
          items: [
            'Club night: one venue, one night. Often 21+. Most end somewhere between 2 and 4 a.m., depending on local law.',
            'Rave or warehouse event: often 18+, and sometimes in an unusual space.',
            'Festival: lots of stages, often over several days. Your first festival covers what changes over a weekend.',
          ],
        },
        {
          kind: 'paragraph',
          text: "You don't need to know the DJs or the genres to have a good night. Plenty of people come for the sound and the crowd and pick up names as they go.",
        },
      ],
    },
    {
      heading: 'Doors, set times and when to arrive',
      blocks: [
        {
          kind: 'paragraph',
          text: "Event pages list a few different times. Here's what they mean.",
        },
        {
          kind: 'callout',
          tone: 'info',
          text: 'Doors is when the line starts moving, not when your favorite DJ goes on.',
        },
        {
          kind: 'list',
          items: [
            'Openers play first. The headliner usually goes on later in the night.',
            'Set times are often posted only a few days before the event.',
            'Last entry can be earlier than closing time. If you plan to show up late, check it.',
            'Arriving near doors usually means a shorter line. Arriving at peak time means a longer wait for ID checks and bag searches.',
            'Know the closing time before you go, so you can plan your ride home.',
          ],
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: "Set times change. Check the event's own updates on the day.",
        },
      ],
    },
    {
      heading: 'What happens at the door',
      blocks: [
        { kind: 'paragraph', text: 'Getting in usually goes like this:' },
        {
          kind: 'list',
          items: [
            "An ID check. Bring a physical ID even if you're clearly over the age limit.",
            'A ticket scan, from your phone or a printed ticket, depending on the event.',
            'A bag search or pat-down. Some events also use metal detectors.',
            'A wristband or hand stamp, which can show your age group or let you back in.',
          ],
        },
        {
          kind: 'paragraph',
          text: 'Some clubs have a coat check. It can be mandatory, and it usually costs money. Getting in: bags, searches and re-entry and Age limits and ID go into more detail.',
        },
      ],
    },
    {
      heading: 'Money',
      blocks: [
        {
          kind: 'list',
          items: [
            'Many events are cashless, so bring a card or set up phone pay. Some festivals take payment only through your wristband.',
            'Drinks and bottled water can be expensive inside.',
            'Lockers and coat check cost extra.',
            'There may be no ATM.',
          ],
        },
      ],
    },
    {
      heading: 'Pace your night',
      blocks: [
        {
          kind: 'paragraph',
          text: 'A night out is long. A few simple habits help you enjoy all of it.',
        },
        {
          kind: 'list',
          items: [
            'Eat a real meal before you go.',
            'Take breaks off the dance floor.',
            'Use the water refill points if there are any. Bring an empty bottle if the event allows one.',
          ],
        },
        {
          kind: 'paragraph',
          text: 'Heat, water and breaks covers how much to drink and when to get help.',
        },
      ],
    },
    {
      heading: 'Going solo or with friends',
      blocks: [
        {
          kind: 'paragraph',
          text: "Going alone is common, and it's fine. Tell someone you trust where you're going and when you expect to be home.",
        },
        {
          kind: 'paragraph',
          text: 'Going with a group? Agree on a meeting spot and check-in times before you go in, because phones often lose signal in a crowd. Staying together and finding help has a simple plan you can copy.',
        },
      ],
    },
    {
      heading: "When something isn't listed",
      blocks: [
        {
          kind: 'paragraph',
          text: "Each event page on The Drop shows the details its listing includes, like age, door time and bag policy. When a detail says \"Not listed\", that doesn't mean there's no rule. It means the listing doesn't say.",
        },
        {
          kind: 'list',
          items: [
            'Check the official event page or the ticket page.',
            "If it's still unclear, ask the venue.",
            'Until you know, plan for the strict version: bring ID, expect no re-entry, and bring a small bag or none.',
            "Don't go by last year's rules or another event's. They change.",
          ],
        },
      ],
    },
  ],
  sources: [],
  related: [
    'what-to-wear-and-bring',
    'entry-and-security',
    'age-and-id',
    'staying-together',
    'getting-there-and-home',
    'your-first-festival',
  ],
};
