import { makeHandlers } from '../../../lib/api.js';
import { getCtx } from '../../../lib/server.js';

export const dynamic = 'force-dynamic';
export const POST = makeHandlers(getCtx).receiveReply;
