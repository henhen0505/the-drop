import type { Guide } from './types';

export const stayingTogether: Guide = {
  slug: 'staying-together',
  title: 'Staying together and finding help',
  summary: 'Plans for no signal, meeting spots that work, and who to find when someone needs help.',
  category: 'at-the-event',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Make a plan before you go in',
      blocks: [
        {
          kind: 'list',
          items: [
            "Choose a meeting spot. A specific sign or entrance works. A food truck or a friend's totem doesn't, because they move.",
            'Set check-in times, like on the hour.',
            "Agree on when you'll leave and how everyone gets home.",
            "Tell someone who isn't going where you'll be and when you expect to be back.",
            'Share your location with your group while you still have signal.',
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          text: "Pick a meeting spot that doesn't move and is easy to describe.",
        },
      ],
    },
    {
      heading: "Assume your phone won't work",
      blocks: [
        {
          kind: 'list',
          items: [
            'Signal often drops in big crowds.',
            'Arrive fully charged, with a power bank.',
            'Screenshot the key info: the map, set times and your ride plan.',
            "Write a friend's number and your ride plan on paper, in case your phone dies.",
          ],
        },
      ],
    },
    {
      heading: 'Learn the layout early',
      blocks: [
        {
          kind: 'list',
          items: [
            'Walk around when you arrive. At a festival, do it in daylight if you can.',
            'Note where the water, medical area, info booth, exits and big landmarks are.',
            'Drop pins for your car or your campsite.',
          ],
        },
      ],
    },
    {
      heading: 'Moving as a group',
      blocks: [
        {
          kind: 'list',
          items: [
            'A totem, flag or light can help your group find each other, where the event allows them.',
            "Check on each other, and don't leave anyone on their own.",
          ],
        },
      ],
    },
    {
      heading: 'If you get separated',
      blocks: [
        {
          kind: 'list',
          items: [
            'Go to your meeting spot at the next check-in time.',
            'Ask at the info booth, or ask any staff member.',
            "Don't wander the whole venue looking. It rarely works.",
          ],
        },
      ],
    },
    {
      heading: 'Going solo',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Going alone is common. Tell someone your plan before you go, and check in with them when you get home. People at raves are usually friendly, and staff are there to help if you need anything.',
        },
      ],
    },
    {
      heading: 'Finding help',
      blocks: [
        { kind: 'paragraph', text: 'Know who to look for before you need them:' },
        {
          kind: 'list',
          items: [
            'Medical or first-aid areas, and roaming medical staff',
            "A peer-support team, if the event has one. Check the event's info for what it's called.",
            'Security',
            'The info booth',
          ],
        },
        {
          kind: 'paragraph',
          text: 'If you see something that worries you, tell staff. Heat, water and breaks lists the signs that mean someone needs help right away.',
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: 'If a friend seems confused or can\'t stay awake, don\'t let them "sleep it off". Get medical staff or call 911.',
        },
      ],
    },
    {
      heading: 'Leave together',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Leave with the people you came with, and make sure everyone has a safe way home before you split up.',
        },
      ],
    },
    {
      heading: 'Tight crowds',
      blocks: [
        {
          kind: 'list',
          items: [
            'If a crowd feels too tight, move toward the edges early.',
            "Don't push.",
            'If someone falls, help them up.',
            'Tell staff if a spot feels unsafe.',
          ],
        },
      ],
    },
  ],
  sources: [
    {
      label: 'MedlinePlus (NIH): Heat emergencies',
      url: 'https://medlineplus.gov/ency/article/000056.htm',
    },
  ],
  related: [
    'heat-water-and-breaks',
    'getting-there-and-home',
    'rave-etiquette',
    'your-first-festival',
  ],
};
