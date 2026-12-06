import Script from 'next/script';

// Changes on every build, so browsers never keep serving an older ledger.js.
const VERSION = Date.now();

export default function Home() {
  return (
    <>
      <div id="app">
        <noscript>This page needs JavaScript to show the ledger.</noscript>
      </div>
      <Script src={`/ledger.js?v=${VERSION}`} strategy="afterInteractive" />
    </>
  );
}
