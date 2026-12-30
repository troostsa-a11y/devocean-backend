import { EXPERIENCE_DETAILS } from '../../src/data/experienceDetails.js';

// Only catalog entries offering an inquiry form can be named in a confirmation.
const experiences = new Map(Object.entries(EXPERIENCE_DETAILS)
  .filter(([, experience]) => experience.operators?.length));

export function experienceFields({ experienceKey, operator, dates = '', guests = '2' }) {
  const experience = experiences.get(experienceKey);
  if (!experience?.operators.some(entry => entry.name === operator)) return null;

  // Reject invalid calendar dates, including those JS rolls into the next month.
  if (dates !== '') {
    if (typeof dates !== 'string' || !/^[0-9]{4}-\d{2}-\d{2}$/.test(dates) || dates.startsWith('0000')) return null;
    const date = new Date(dates);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== dates) return null;
  }

  const count = guests === '' ? '2' : guests;
  if (typeof count !== 'number' && typeof count !== 'string') return null;
  if (!/^[1-9]\d?$/.test(String(count))) return null;

  return { sanitizedExperience: experience.title, sanitizedDates: dates, sanitizedGuests: String(count) };
}
