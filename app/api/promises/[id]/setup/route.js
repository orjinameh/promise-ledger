import { makeHandlers } from '../../../../../lib/api.js';
import { getCtx } from '../../../../../lib/server.js';

export const dynamic = 'force-dynamic';
const h = makeHandlers(getCtx);

// Next 15 passes params as a promise; awaiting a plain object (Next 14) also works.
export const POST = async (req, ctx) => h.setup(req, (await ctx.params).id);
