import { makeHandlers } from '../../../lib/api.js';
import { getCtx } from '../../../lib/server.js';

export const dynamic = 'force-dynamic';
const h = makeHandlers(getCtx);

export const GET = h.listPromises;
export const POST = h.createPromise;
