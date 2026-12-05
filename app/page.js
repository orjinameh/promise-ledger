import Script from 'next/script';

export default function Home() {
  return (
    <>
      <div id="app">
        <noscript>This page needs JavaScript to show the ledger.</noscript>
      </div>
      <Script src="/ledger.js" strategy="afterInteractive" />
    </>
  );
}
