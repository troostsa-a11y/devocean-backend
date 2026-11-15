// The owner's English source copy. Keep the translated story in sync with this
// content, rather than falling back to the page's former promotional cards.
export const STORY_COPY = {
  hero: {
    eyebrow: 'Our Story · Ponta do Ouro',
    title: 'From a dive centre to a garden lodge',
    subtitle: 'DEVOCEAN Lodge is a family-run lodge in the heart of Ponta do Ouro, Mozambique. Our tropical garden is about 300 metres from the beach.',
    byline: 'By Sean, DEVOCEAN Lodge',
  },
  photos: {
    pending: 'Photograph to follow',
    garden: 'Looking into the garden',
    origins: 'The early dive-centre days',
    team: 'Part of the DEVOCEAN Lodge team',
  },
  origins: {
    title: 'How it began',
    p1: 'In 2011, my son and his partner brought equipment from a diving venture near Cape Town to Ponta do Ouro, where they took over a dive centre. The business proved harder to run than they’d expected. By the end of 2014, they’d decided to step away. I moved to Mozambique in December 2015 and took over, hoping to keep the project going.',
    p2: 'That early connection to diving and the ocean inspired the name DEVOCEAN Lodge. Over time, as we listened to guests and improved the property a little at a time, giving people a place to stay became our main work.',
  },
  garden: {
    title: 'We built around the garden',
    p1: 'The palms and Indian almond trees were here before much of the lodge, and they’ve grown considerably over the past decade. As we added accommodation, we worked around them. That’s how the tents, thatched roofs and small roundavels came to sit among the trees.',
    p2: 'We took down one Safari Tent to make room for another cottage, so we now have nine guest units, each with its own terrace. You can sleep under canvas in a Safari Tent or Comfort Tent, or choose the air-conditioned Garden Cottage or Thatched Chalet. As the lodge grows, we want to keep the shade, the space to sit outside and the time to get to know our guests.',
  },
  community: {
    title: 'Part of Ponta do Ouro',
    p1: 'Our local team looks after the rooms, the garden and the kitchen. We buy from local suppliers whenever we can. When guests ask where to dive or where to eat, we point them towards the operators, restaurants and markets we know in the village.',
  },
  table: {
    title: 'Around our table',
    p1: 'Breakfast is included with every stay and served in the garden, with fresh Mozambican bread and eggs from our own hens. If you’re heading out for an early dive, ask us about having breakfast before you leave or when you get back.',
    p2: 'In the evening, we prepare dinner for guests who order ahead. Our kitchen team is also trying out new dishes for the menu, inspired by the meals I remember best from my years organising expeditions, tours and safaris around the world. We work through the recipes together and adapt them to the ingredients we can find here.',
    linkText: 'See how breakfast and dinner work',
  },
  wider: {
    title: 'Our wider work',
    p1: 'Raising hens and selling eggs gave us firsthand experience of what goes into getting local food to customers. That experience helped shape COOPAgri, a platform that helps small producers and cooperatives organise their farm work and reach local buyers.',
    p2: 'At Aldeia Sotiba, we’re working towards a guest farm by the lake where visitors from around the world can slow down and experience a simpler rhythm of daily life. We also plan to share what we’ve learned with local residents and students through hands-on work in growing food, raising animals, processing harvests and managing soil and water to keep the land productive over time.',
  },
  cta: {
    title: 'Stay with us in Ponta do Ouro',
    bookButton: 'Check rates and availability',
    viewButton: 'Explore the accommodation',
  },
};

// Supply an object with src, width and height when each owner-selected photo
// arrives. Null deliberately renders a labelled space, not a broken image or a
// substitute photograph presented as the real garden, dive centre or team.
export const STORY_PHOTOS = {
  garden: {
    src: '/photos/story-garden-view.webp',
    width: 1600,
    height: 901,
  },
  origins: {
    src: '/photos/story-early-days.webp',
    width: 1000,
    height: 563,
  },
  team: {
    src: '/photos/story-lodge-team.webp',
    width: 1195,
    height: 896,
  },
};
