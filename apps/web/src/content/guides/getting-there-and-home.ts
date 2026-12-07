import type { Guide } from './types';

export const gettingThereAndHome: Guide = {
  slug: 'getting-there-and-home',
  title: 'Getting there and home',
  summary: 'Plan the ride home before you leave, because 3 a.m. is the hard part.',
  category: 'getting-home',
  sensitivity: 'general',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Plan both directions',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Getting there is the easy part. Getting home at 3 a.m., tired and with a low battery, is harder. Sort it out before you leave the house.',
        },
        {
          kind: 'list',
          items: [
            'Know the end time and the last-entry time.',
            "Decide how you're getting home, and have a backup.",
            'Share the plan with your group.',
          ],
        },
        {
          kind: 'callout',
          tone: 'info',
          text: 'Screenshot your ride plan and the pickup spot before you go in.',
        },
      ],
    },
    {
      heading: 'Rideshare',
      blocks: [
        {
          kind: 'list',
          items: [
            'At big or remote events, expect surge pricing and long waits at closing time.',
            "Pickup is often in a set lot, which can be a long walk away. Some events don't allow street pickups.",
            'Have a backup: a taxi, a shuttle, a friend or transit.',
            'Save enough battery to use the app.',
            'Check that the car and driver match what the app shows before you get in.',
            'Share your trip status with a friend.',
          ],
        },
      ],
    },
    {
      heading: 'Shuttles and transit',
      blocks: [
        {
          kind: 'list',
          items: [
            'Official shuttles often need to be booked ahead, and they stop running at a set time. Know when the last one leaves.',
            'Check late-night transit times before you go.',
          ],
        },
      ],
    },
    {
      heading: 'Driving and parking',
      blocks: [
        {
          kind: 'list',
          items: [
            'Parking passes may be sold separately.',
            'Lots can close after hours, and cars left behind can be towed.',
            'Drop a pin where you parked, take a photo, and note the lot number or name.',
            'Exit traffic can take hours.',
            "Don't run the engine to sleep or cool off while parked, and check whether the event allows sleeping in cars at all. Your first festival explains the carbon monoxide risk.",
          ],
        },
      ],
    },
    {
      heading: 'Too tired to drive',
      blocks: [
        {
          kind: 'callout',
          tone: 'caution',
          text: 'Staying awake for 24 hours affects you about as much as a blood alcohol level of 0.10%, which is over the legal limit for driving.',
        },
        {
          kind: 'list',
          items: [
            "If you're struggling to stay awake, pull over somewhere safe and rest. Rolling down the window or turning up the music won't keep you alert.",
            'Switch drivers, nap before you leave, or stay another night.',
          ],
        },
      ],
    },
    {
      heading: 'Never drive after drinking',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Plan a sober driver or another way home before the night starts.',
        },
        {
          kind: 'paragraph',
          text: "Alcohol and no sleep add up. When you're already tired, even a small amount of alcohol makes your driving worse.",
        },
      ],
    },
    {
      heading: 'Driving to a festival',
      blocks: [
        {
          kind: 'list',
          items: [
            'Get your car checked before a long trip.',
            'Download offline maps. Signal near the site may be weak.',
            "Near the site, follow the event's signs over your GPS.",
            'Know your arrival window.',
          ],
        },
      ],
    },
  ],
  sources: [
    {
      label: 'CDC/NIOSH: Risks from not getting enough sleep, impaired performance (archived page)',
      url: 'https://archive.cdc.gov/www_cdc_gov/niosh/emres/longhourstraining/impaired.html',
    },
    {
      label: 'CDC/NIOSH: Risks from not getting enough sleep, drowsiness (archived page)',
      url: 'https://archive.cdc.gov/www_cdc_gov/niosh/emres/longhourstraining/drowsy.html',
    },
  ],
  related: ['staying-together', 'your-first-rave', 'your-first-festival', 'heat-water-and-breaks'],
};
