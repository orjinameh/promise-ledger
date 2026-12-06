/** @type {import('next').NextConfig} */
export default {
  async headers() {
    // The interface script is plain JavaScript in /public. Make browsers check for a new copy.
    return [{ source: '/ledger.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] }];
  },
};
