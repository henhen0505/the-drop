import type { Guide } from './types';

export const heatWaterAndBreaks: Guide = {
  slug: 'heat-water-and-breaks',
  title: 'Heat, water and breaks',
  summary: 'How to stay cool, drink the right amount, and know when to get help, indoors or out.',
  category: 'at-the-event',
  sensitivity: 'safety',
  lastReviewed: '2026-12-07',
  sections: [
    {
      heading: 'Why raves get hot',
      blocks: [
        {
          kind: 'paragraph',
          text: "Hours of dancing, a packed crowd, and heat and humidity add up. That's true indoors as well as outside. These things raise your risk of overheating:",
        },
        {
          kind: 'list',
          items: [
            'Being active for a long time in high heat or humidity.',
            'Not being used to the heat. The first hot event of the season can hit harder.',
            'Wearing too much clothing, like heavy costumes or furs.',
            'Drinking alcohol.',
          ],
        },
      ],
    },
    {
      heading: 'Water: enough, not too much',
      blocks: [
        {
          kind: 'paragraph',
          text: "You need water when it's hot and you're dancing. But more isn't always better.",
        },
        {
          kind: 'list',
          items: [
            "Sip water regularly while it's hot and you're active. Don't wait until you feel very thirsty.",
            "Don't chug, and don't force down water you don't want.",
            'Drinking far more than your body needs can drop the salt level in your blood too low, and that can be dangerous.',
            "Public-health guidance for people working in heat says to drink no more than about 6 cups (48 oz) an hour. That's a limit, not a goal.",
            "On a long, sweaty night, water alone doesn't replace the salt you lose. Eat real food, or have a sports drink.",
            'Use water refill stations if there are any. Bring an empty bottle or hydration pack if this event allows one.',
          ],
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: "More water isn't always better. Drinking far more than you sweat out can be dangerous too.",
        },
        {
          kind: 'callout',
          tone: 'info',
          text: "Alcohol doesn't count toward your water, and neither do drinks high in caffeine or sugar. Alcohol also makes overheating more likely.",
        },
      ],
    },
    {
      heading: 'Take breaks',
      blocks: [
        {
          kind: 'list',
          items: [
            'Plan regular rests in shade or a cooler space, and sit down.',
            'Rest more often as the heat goes up.',
            'At a club, step out to a patio or a cooler room if there is one.',
          ],
        },
      ],
    },
    {
      heading: 'Dress for the heat',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Wear loose, lightweight, light-colored clothes. Add a hat for daytime events, and take off heavy layers when you warm up.',
        },
      ],
    },
    {
      heading: 'Signs to stop and cool down',
      blocks: [
        {
          kind: 'paragraph',
          text: 'Stop and take a break if you or a friend notice any of these:',
        },
        {
          kind: 'list',
          items: [
            'Cramps',
            'Very heavy sweating',
            'Feeling very tired',
            'Dizziness',
            'Headache',
            'Nausea',
          ],
        },
        {
          kind: 'paragraph',
          text: "Get out of the crowd to shade or a cooler area. Sit down, sip some water, and tell a friend how you feel. If you throw up, or it doesn't get better, or it gets worse, go to medical staff.",
        },
      ],
    },
    {
      heading: 'Get help right away',
      blocks: [
        {
          kind: 'paragraph',
          text: 'These signs mean someone needs medical help now:',
        },
        {
          kind: 'list',
          items: [
            'Confusion or acting strangely',
            'Slurred speech',
            'Fainting or not responding',
            'A seizure',
            'Very hot skin',
          ],
        },
        {
          kind: 'paragraph',
          text: 'Get medical staff or security, or call 911, right away. Stay with the person until help arrives.',
        },
        {
          kind: 'callout',
          tone: 'caution',
          text: 'Confused, fainting, or not making sense? Get medical staff or call 911 now, and stay with them.',
        },
        {
          kind: 'paragraph',
          text: "Several problems look alike at first. Heat illness and drinking too much water can both cause confusion, headache and nausea. You don't need to work out which it is. That's the medical team's job. Your job is to get help.",
        },
      ],
    },
    {
      heading: 'Before you go',
      blocks: [
        {
          kind: 'list',
          items: [
            'Check the forecast.',
            'When you arrive, find out where the water, shade and medical areas are.',
            'Eat a real meal beforehand.',
            'Some medicines make overheating more likely. If you take a medicine regularly, ask your doctor or pharmacist about heat.',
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
    {
      label: 'MedlinePlus (NIH): Low blood sodium',
      url: 'https://medlineplus.gov/ency/article/000394.htm',
    },
    {
      label: 'OSHA: Water. Rest. Shade.',
      url: 'https://www.osha.gov/heat-exposure/water-rest-shade',
    },
    { label: 'OSHA: Heat', url: 'https://www.osha.gov/heat-exposure' },
    {
      label: 'CDC/NIOSH: Working in heat (archived page)',
      url: 'https://archive.cdc.gov/www_cdc_gov/niosh/newsroom/feature/working-in-heat.html',
    },
    {
      label: 'CDC/NIOSH: Heat stress, workplace recommendations',
      url: 'https://www.cdc.gov/niosh/heat-stress/recommendations/index.html',
    },
    {
      label: 'National Weather Service: Heat illness',
      url: 'https://www.weather.gov/safety/heat-illness',
    },
    {
      label:
        'Whitfield AHN. Too much of a good thing? The danger of water intoxication in endurance sports. British Journal of General Practice, 2006',
      url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1872071/',
    },
  ],
  related: ['staying-together', 'what-to-wear-and-bring', 'your-first-festival', 'your-first-rave'],
};
