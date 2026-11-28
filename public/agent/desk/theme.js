// Applies the saved Desk theme (dark by default, or light) before the page paints, so it never flashes.
// Two backgrounds only (23 Nov 2026): black, or white. The browser bar follows.
try { if (localStorage.getItem("troya.theme") === "light") { document.documentElement.dataset.theme = "light"; document.querySelector('meta[name="theme-color"]')?.setAttribute("content", "#ffffff"); } } catch (e) { /* storage blocked: stay dark */ }
// Android wallet browsers (MetaMask and the like) report a bottom safe-area inset although their own toolbar already sits
// under the page, which left an empty black band under the tab bar (lynx_evo, 28 Nov 2026): no second gap there
try { var ua = navigator.userAgent || ""; if (/Android/i.test(ua) && /MetaMaskMobile|Trust|OKApp|OKEx|Rabby|CoinbaseWallet|Phantom|Bitget|TokenPocket|imToken|Rainbow|Zerion/i.test(ua)) document.documentElement.classList.add("wallet-android"); } catch (e) { /* no user agent: keep the inset */ }
