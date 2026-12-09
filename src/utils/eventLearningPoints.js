// "What attendees will learn" on an event: up to 6 { heading, description } points, the
// first 2 mandatory. Frontend mirror: LEARNING_POINT_* constants in ServicesSection.jsx.

const MAX_LEARNING_POINTS = 6;
const MIN_LEARNING_POINTS = 2;
const LEARNING_HEADING_MAX = 80;
const LEARNING_DESCRIPTION_MAX = 250;

/**
 * Cleans a submitted list and validates it for an event.
 * Blank rows are dropped and the rest keep their order, so the stored list is always
 * 1..n points with no gaps (the Webflow slots fill from 1 upwards).
 * @returns {{ points: {heading: string, description: string}[], error: string | null }}
 */
function normaliseLearningPoints(raw) {
  if (!Array.isArray(raw)) {
    return { points: [], error: `Add at least ${MIN_LEARNING_POINTS} things attendees will learn.` };
  }
  if (raw.length > MAX_LEARNING_POINTS) {
    return { points: [], error: `You can add up to ${MAX_LEARNING_POINTS} learning points.` };
  }
  const points = [];
  for (const row of raw) {
    const heading     = typeof row?.heading === 'string' ? row.heading.trim() : '';
    const description = typeof row?.description === 'string' ? row.description.trim() : '';
    if (!heading && !description) continue;
    if (!heading || !description) {
      return { points: [], error: 'Each learning point needs both a heading and a description.' };
    }
    if (heading.length > LEARNING_HEADING_MAX) {
      return { points: [], error: `A learning point heading must be ${LEARNING_HEADING_MAX} characters or fewer.` };
    }
    if (description.length > LEARNING_DESCRIPTION_MAX) {
      return { points: [], error: `A learning point description must be ${LEARNING_DESCRIPTION_MAX} characters or fewer.` };
    }
    points.push({ heading, description });
  }
  if (points.length < MIN_LEARNING_POINTS) {
    return { points: [], error: `Add at least ${MIN_LEARNING_POINTS} things attendees will learn.` };
  }
  return { points, error: null };
}

module.exports = {
  MAX_LEARNING_POINTS, MIN_LEARNING_POINTS, LEARNING_HEADING_MAX, LEARNING_DESCRIPTION_MAX,
  normaliseLearningPoints,
};
