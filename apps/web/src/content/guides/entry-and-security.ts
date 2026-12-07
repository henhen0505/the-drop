import type { Guide } from './types';

export const entryAndSecurity: Guide = {
  slug: 'entry-and-security',
  title: 'Getting in: bags, searches and re-entry',
  summary:
    'How security works, what surprises first-timers, and how not to lose your stuff at the gate.',
  category: 'before',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Three checks before you leave',
      blocks: [
        {
          kind: 'list',
          items: [
            'ID: physical, current, and on you.',
            "Ticket or wristband: loaded, activated, and on your wrist if it's a band.",
            "Bag: one that fits this event's rules, or no bag at all.",
          ],
        },
      ],
    },
    {
      heading: 'What security does',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Expect a line, then a ticket and ID check, then a bag search and a pat-down. Some events add metal detectors, dog sweeps or airport-style screening.',
        },
        {
          kind: 'list',
          items: [
            "You'll be searched again every time you go back in.",
            'Staff have the final say on which items come in and which IDs they accept.',
            'Lines are slowest at peak arrival time. Getting there closer to doors helps.',
          ],
        },
      ],
    },
    {
      heading: 'Bag policies, decoded',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Bag rules are some of the most specific rules an event has, and they vary a lot. The common types:',
        },
        {
          kind: 'list',
          items: [
            'Clear bags only, up to a maximum size.',
            "A small clutch or fanny pack allowed even when other bags aren't.",
            'A limit on how many pockets or compartments a bag has.',
            "Hydration packs allowed only if they're empty when you arrive. Some events don't allow backpack-style packs at all.",
          ],
        },
        {
          kind: 'paragraph',
          text: 'Size is measured with the bag full, and some events check it with a sizer box at the gate.',
        },
        { kind: 'callout', tone: 'info', text: 'No bag is the quickest way through security.' },
      ],
    },
    {
      heading: 'Items that surprise first-timers',
      blocks: [
        {
          kind: 'paragraph',
          text: "These trip people up. Every event's list is different, so check this one's.",
        },
        {
          kind: 'list',
          items: [
            'Aerosols, including spray sunscreen and spray deodorant',
            'Unsealed items like gum, lip balm, tampons, cigarettes, vape liquid and over-the-counter medicine. Some events want them sealed, and some ban them.',
            'Outside food and drinks',
            'Glass',
            'Frozen water bottles',
            'Metal chains or studs',
            'Totems, flags and signs. Some events allow them with size and material rules, and others ban them.',
            'Costumes that look like staff or security uniforms',
            'Cameras with detachable lenses',
            'Laser pointers',
            'Large speakers',
            'Markers and stickers',
            'Umbrellas and chairs',
          ],
        },
      ],
    },
    {
      heading: 'Medication and medical needs',
      blocks: [
        {
          kind: 'paragraph',
          text: 'This part is about getting your items through the gate, not medical advice.',
        },
        {
          kind: 'list',
          items: [
            'Bring prescription medicine in its original pharmacy-labeled container with your name on it.',
            "Some events ask to see a prescription or a doctor's note at entry.",
            'Rules for over-the-counter medicine vary a lot between events.',
          ],
        },
        {
          kind: 'paragraph',
          text: "If you have a medical device, a dietary need or another access need, contact the event's access or accessibility team before the date. They can tell you what to bring and how entry will work for you.",
        },
      ],
    },
    {
      heading: "If something isn't allowed",
      blocks: [
        {
          kind: 'paragraph',
          text: "Banned items are usually taken at the gate. There's often nowhere to store them, so your only choices are walking back to your car or the trash. If you're not sure about something, ask the event before you go, or leave it at home.",
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: 'Confiscated items are almost never given back.',
        },
      ],
    },
    {
      heading: 'Re-entry',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Re-entry means leaving and coming back in. Events handle it in different ways:',
        },
        {
          kind: 'list',
          items: [
            "No re-entry: once you leave, you're done for the night.",
            'Re-entry with a ticket scan or a hand stamp.',
            'Re-entry on foot, but not by car.',
            'Re-entry for multi-day passes, but not single-day passes.',
            'At some clubs, you can step out only to a smoking area.',
          ],
        },
        {
          kind: 'paragraph',
          text: "Many events also have a last-entry time. If re-entry isn't allowed, carry everything you'll need for the night when you go in.",
        },
      ],
    },
    {
      heading: "When something isn't listed",
      blocks: [
        {
          kind: 'paragraph',
          text: 'If re-entry, bag policy or prohibited items say "Not listed" on the event page, plan for the strict version: no re-entry, a small or clear bag, and a standard banned list like the one above. Then check the official event page.',
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: "Rules change from year to year and from event to event. Go by this event's own list, not last year's or another event's.",
        },
      ],
    },
    {
      heading: 'Lockers and coat check',
      blocks: [
        {
          kind: 'list',
          items: [
            'Lockers can often be reserved ahead of time.',
            'At clubs, coat check can be mandatory and paid, and large bags may be refused.',
          ],
        },
      ],
    },
  ],
  sources: [],
  related: [
    'age-and-id',
    'what-to-wear-and-bring',
    'your-first-rave',
    'your-first-festival',
    'ticket-types-explained',
  ],
};
