import { waitUntil } from '@vercel/functions';

// Work that goes on after a request has been answered, such as a message to the freelancer. On Vercel the
// function may stop as soon as it has answered, so it is told to stay for this. Elsewhere it just runs.
export function background(work) {
  const done = Promise.resolve(work).catch((err) => console.error('background', err?.message || err));
  waitUntil(done);
  return done;
}
