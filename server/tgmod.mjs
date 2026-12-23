// Group moderation for t.me/troyaagent: removes shilling of other coins, call-channel ads, paid-promo offers and
// forwarded ads, and handles /report. A first offence is removed with a warning; a second one inside 24 hours, or a
// message that is plainly spam or a scam, is a ban (with all their messages revoked). Admins, the bot and our own
// channels are never touched. The join guard in tgbot.mjs still handles newcomers.
//   score(text)  → how promotional a message reads (3+ = remove on sight, 2+ = remove when a member reports it)
//   screen(m, tg, me) → true when the message was handled (removed or a command) and the bot should stay quiet
import { readFileSync, writeFileSync } from "node:fs";
const OWN_HANDLES = /^(trojantroya_bot|troyaagent|troyasentry|admin|admins)$/i;
const OWN_CHATS = new Set([String(process.env.SENTRY_CHANNEL_ID || "-1004430431881")]);
const MAJORS = /^(TROYA|ETH|WETH|BTC|WBTC|HYPE|SOL|USDC|USDT|USDG|NVDA|TSLA|AAPL|SPY|QQQ|AMZN|MSFT|GOOGL|META)$/i;

export const BLACKLIST = /f[o0]urtis|fourvote|fourrank|gem\s?pump|dexvra|majors?boosts?|coin_?trending|hood\s?hunters?|dex\s?socials?|coinsniper|coinmooner|coinhunt\b|gemfinder|freshcoins|top100token/i;
// places a holder may fairly ask about; the listing-seller script below never fires on these
const VENUES = String.raw`(?:dex\s?screener|coin\s?gecko|gecko\s?terminal|coin\s?market\s?cap|cmc|cg|uniswap|pons|robinhood|hyperliquid|binance|coinbase|bybit|okx|kraken|kucoin|gate|mexc|bitget|dextools|birdeye|gmgn|x|twitter|telegram|tg)\b`;
// the listing seller's script: seed "still not listed on X", "the more listings the better", "confirm our listing on X", "update our socials on X"
const LISTING = new RegExp([
  String.raw`\bnot\s+(?:yet\s+)?listed\s+on\s+(?!${VENUES})[A-Za-z]`,
  String.raw`\b(?:have|did)\s+you\s+(?:considered?|thought\s+(?:of|about))\s+(?:getting\s+)?list(?:ing|ed)\s+on\b`,
  String.raw`\b(?:the\s+)?more\s+listings\b`,
  String.raw`\blisted\s+on\s+(?:all|every|more|many|multiple)\s+(?:the\s+)?(?:major\s+|big\s+|top\s+)?(?:platforms?|sites?|directories|trackers)\b`,
  String.raw`\bget\s+(?:us\s+|it\s+)?(?:on|listed\s+on)\s+(?:more|all|every)\s+(?:the\s+)?(?:sites?|platforms?|directories|trackers)\b`,
  String.raw`\bconfirm\s+(?:our|the|your|my)\s+listing\b`,
  String.raw`\bupdate\s+(?:our|the|your)\s+(?:telegram|tg|x|twitter|website|socials?|links?|info|profile)\b[^\n]{0,40}\bon\s+(?!${VENUES})[A-Za-z]`,
].join("|"), "i");
// fake "V2 / relaunch / migration" announcements that send holders to a drainer bot, and bots posing as DexScreener or Troya.
// Admins post real news and are never screened, so a member's "migration portal" or look-alike bot is a scam: a ban at once.
const IMPOSTOR = new RegExp([
  String.raw`\b(?:v2|migrat\w*|relaunch\w*|allocation|airdrop)\b[^]{0,400}?\b(?:portal|bot|link|dapp|site|here)\b\s*[:\-–—]?\s*(?:👉\s*)?(?:@(?!(?:trojantroya_bot|troyaagent|troyasentry)\b)[A-Za-z0-9_]{4,}|https?:\/\/(?!(?:www\.)?(?:troya\.codes|x\.com|twitter\.com|dexscreener\.com|robinhoodchain\.blockscout\.com|t\.me\/(?:troyaagent|troyasentry|trojantroya_bot))\b))`,
  String.raw`\bverify\s+(?:your\s+|their\s+)?(?:previous\s+|old\s+)?(?:token\s+)?holdings\b`,
  String.raw`\b(?:v2|holder|token)\s+(?:allocation|migration)\b[^]{0,400}?(?:eligible\s+holders|official\s+updates|portal)`,
  String.raw`@(?!trojantroya_bot\b)[A-Za-z0-9_]*(?:d[e3]x[a-z0-9_]{0,8}n[e3]r|tr[o0]ya|claim|airdrop|migrat|rectif|validat|walletconnect)[A-Za-z0-9_]*bot\b`,
  // "me and the rest of the team are working on something for holders, hit me up to get added" (22 Nov, three in one day)
  String.raw`\b(?:me\s+and\s+the\s+(?:rest\s+of\s+(?:the\s+)?)?team|the\s+team\s+and\s+(?:i|me)|(?:i|we)\s+(?:and\s+the\s+team\s+)?(?:have\s+been|are|been)\s+working\s+(?:behind\s+the\s+scenes\s+)?on\s+something)\b[^]{0,300}?\b(?:hit\s+me\s+up|(?:dm|inbox|message|pm)\s+me|get\s+(?:you\s+)?added)\b`,
].join("|"), "iu");
// "private holders group / whales chat" and "hit me up, I'll get you added": each half alone is a question, together the scam
const DM_ASK = /\b(?:send|drop|shoot)\s+(?:me\s+|us\s+)?(?:a\s+)?(?:d[il1]rect\s+|pr[il1]vate\s+){1,2}(?:mess?age|msg|dm|pm)\b|\bhit\s+me\s+up\b|\bsend\s+me\s+a\s+(?:message|msg|pm|text)\b|\b(?:message|msg|pm|text)\s+me\b|\bget\s+(?:you\s+)?added\b|\bi.?ll\s+(?:get\s+you\s+)?add(?:ed)?\s+you\b/i;
const PRIVATE_CHAT = /\b(?:private|exclusive|secret|inner|vip)\s+(?:holders?|whales?|alpha|investors?|community)\s+(?:group|chat|channel|circle)\b|\bwhales?\s+(?:chat|group|channel|circle)\b|\bholders?\s+only\s+(?:group|chat)\b/i;
// "I am co-founder of X, I have a partnership offer, who is the best person to discuss this with?"
const PARTNERSHIP = /\b(?:partnership|collaboration|collab)\s+(?:offer|proposal|opportunit\w*|deal)\b|\bbest\s+person\s+to\s+(?:discuss|talk|speak|contact|reach)\b|\b(?:discuss|talk\s+about)\s+(?:a\s+|this\s+|the\s+|potential\s+)?(?:partnership|collaboration|collab)\b/i;
// a promo, collab or DM pitch aimed at the team ("message me if you're open to a collab", "come inbox", "follow me back",
// "need more eyes on your coin?"): owner, 23 Nov 2026, "we don't accept these": the first one is removed with a warning,
// a second inside 24 hours is a ban (the same two strikes as other promo)
const PITCH_ASK = /\b(?:d\.?m|inbox|pm|message|msg|text)\s+(?:me|us)\b|\bcome\s+(?:to\s+(?:my\s+)?)?inbox\b|(?:^|[!.?,]\s*)inbox\s*(?:📥|📩|now|me|us)?\s*[!.]*$|\bfollow\s*(?:me\s*)?back\b|\bf4f\b|\bmore\s+eyes\s+on\s+(?:your|ur)\b|\bhype\s+partner\b|\blet['’]?s\s+(?:collab(?:orate)?|partner)\b|\b(?:get|getting|go|put)\s+(?:us\s+|you\s+|troya\s+|it\s+)?trending\s+on\b|\btrending\s+on\s+\S+\.(?:com|io|xyz|net|app|bot)\b|\bpeak\s?buy\s?bot\b|\bmake\s+(?:some\s+)?noise\s+(?:around|for)\s+(?:your|ur)\b|\b(?:open\s+to|explore|discuss|talk\s+about)\s+(?:a\s+)?(?:collab|collaboration|partnership)\b|\bcollab\s+(?:with\s+(?:you|us)|offer|opportunit\w*)\b|\bcan\s+you\s+d\.?m\s+me\b|\b(?:send|drop|shoot)\s+(?:me|us)\s+(?:a\s+)?(?:message|msg|dm|pm|text)\b|\bcheck\s+(?:your|ur)\s+dms?\b/i;
export const pitchAsk = (text) => PITCH_ASK.test(fold(text));
// a member whose name claims a team role (or is the project's own name): nothing on its own, a ban with any promo or DM ask
export const IMPOSTOR_NAME = /co.?founder|\bfounder\b|\bowner\b|\bceo\b|\bcto\b|\bcmo\b|\badmin\b|\bmoderator\b|\bmod\b|\bdev\b|\bdeveloper\b|\bsupport\b|\bofficial\b|\bteam\b|^\s*troya(?:\s+(?:agent|team|support|official|dev|admin))?\s*$/i;
// letters swapped to slip past filters: "hoIders" (capital I for l), Cyrillic or Greek look-alikes, 𝐟𝐚𝐧𝐜𝐲 letters
const FOLD_FROM = [..."аеорсухіјѕԁһԛԝкмнтвαβεζηικμνορτυχ"], FOLD_TO = [..."aeopcyxijsdhqwkmhtbabezhikmnoptyx"];
const FOLD = new Map(FOLD_FROM.map((c, i) => [c, FOLD_TO[i]]));
export const fold = (x) => String(x || "").normalize("NFKC")
  .replace(/[Ͱ-ϿЀ-ԯ]/g, (c) => FOLD.get(c) ?? (FOLD.has(c.toLowerCase()) ? FOLD.get(c.toLowerCase()).toUpperCase() : c))
  .replace(/(?<=[a-z])I(?=[a-z])/g, "l")
  .replace(/(?<=[A-Za-z])0(?=[A-Za-z])/g, "o");
const nameOf = (u) => fold([u?.first_name, u?.last_name].filter(Boolean).join(" "));
const fakeName = (u) => IMPOSTOR_NAME.test(nameOf(u)) || ADMIN_COSTUME.test(nameOf(u));
// a display name that advertises its own bio ("Peter (Read Bio 100x)", "check my bio", "link in bio"): a promo account,
// whatever it writes (18 Nov: two members reported one)
const PROMO_NAME = /\b(?:read|check|see|look\s*at|visit)\s*(?:my\s*)?bio\b|\b(?:link|links|calls?|gems?)\s*(?:in|on)\s*(?:my\s*)?bio\b|\bbio\b[^a-z]{0,6}\d{2,4}\s*x\b/i;
export const promoName = (u) => PROMO_NAME.test(nameOf(u));
// "urgent announcement for all holders, important information regarding your holdings": the bait half of a DM scam
const HOLDINGS_BAIT = /\b[il1]mportant\s+[il1]nformat[il1]on\s+(?:regarding|about|on|for)\s+(?:your|ur)\b|\burgent\s+ann[o0]uncement\b|\bregarding\s+(?:your|ur)\s+(?:h[o0][il1]dings|wallets?|tokens|funds|bags)\b/i;
// a member named as the project or its bot ("Troya Agent", "Tr0ya Ag3nt", "Troya | Agent", "Troya Support"): Troya never posts
// as a member, so any message from one is removed and the account banned. Checked on every message, since scammers join under
// another name and rename later.
const squeeze = (x) => fold(x).toLowerCase().replace(/0/g, "o").replace(/1/g, "i").replace(/3/g, "e").replace(/[4@]/g, "a").replace(/[5$]/g, "s").replace(/7/g, "t").replace(/[^a-z]/g, "");
// a name that is nothing but a team title ("DEV", "Owner", "Admin", "𝐒𝐮𝐩𝐩𝐨𝐫𝐭"): banned at join, before the scam message
// comes (18 Nov: "DEV" joined and asked every holder to DM). A real name with a title in it ("Dev Patel") is not touched.
const TITLES = new Set(["dev", "devs", "developer", "owner", "admin", "administrator", "moderator", "mod", "mods", "support", "team", "official",
  "ceo", "cto", "cmo", "founder", "cofounder", "helpdesk", "customersupport", "devteam", "teamsupport", "supportteam", "teamdev", "admins", "officialsupport", "adminteam"]);
// a display name dressed as an admin's warning ("TIME IS PRECIOUS [ NEVER DM FIRST ]", "Admins will never DM you"): the
// classic fake-admin costume, banned at join like a bare title
const ADMIN_COSTUME = /never\s*(?:dm|pm|message|msg|text)\s*(?:you\s*)?f[a-z]{2,4}t\b|(?:admins?|mods?|team)\s*(?:will\s*)?never\s*(?:dm|pm|message)|\bdm\s*(?:me\s*)?for\s*(?:help|support)\b/i;
export function titleOnlyName(u) {
  if (!u || u.is_bot) return false;
  const raw = fold([u.first_name, u.last_name].filter(Boolean).join(" "));
  if (ADMIN_COSTUME.test(raw)) return true;
  const n = squeeze(raw);
  return !!n && TITLES.has(n);
}
export function posesAsProject(u) {
  if (!u || u.is_bot) return false;
  const n = squeeze([u.first_name, u.last_name].filter(Boolean).join(" ")), h = squeeze(u.username);
  return /troyaagent|trojantroya|troyasentry/.test(n)
    || /^troya(?:team|support|official|admin|dev|mod|bot|news|updates?|announcements?|help|helpdesk|care|ai)?$/.test(n)
    || /troyaagent|trojantroya|troyasentry|troya(?:support|admin|official|team|help|dev|mod)/.test(h);
}
// a sex / hookup ad in the bio (8 Dec 2026: "Oli🍑", bio "I am down for hookup, I am available now and ready to have some fun💦")
const ADULT = /\b(?:hook\s*-?\s*ups?|horny|nudes?|nsfw|onlyfans|only\s+fans|sexting|sexy\s+(?:pics?|videos?|chat)|escorts?|sugar\s*(?:daddy|baby|mommy))\b|\bsex\b|🔞|💦/i;
export function adultBio(bio) {
  return ADULT.test(fold(String(bio || "")));
}
// selling listings, trending spots, boosts or votes: "listed on @x", "boost your token with @x", "I can add the rocket to 300", trending-bot posts
const SERVICES = /\b(?:list(?:ed|ing)?|trend(?:ing)?|votes?|boost(?:s|ed|ing)?)\b[^\n@]{0,40}\b(?:on|at|with|via|by|in|from)\s+@(?!(?:trojantroya_bot|troyaagent|troyasentry|admin|admins)\b)[A-Za-z0-9_]{4,32}|\bI\s+can\s+(?:add|get|give|push|bring|increase|take|raise|pump|boost|move|send)\b[^\n]{0,60}\b(?:votes?|rockets?|flames?|holders|volume|trending|views|members|engagement)\b|\b(?:add|increase|take|raise|pump)\s+(?:up\s+)?the\s+(?:rockets?|flames?|votes?)|\bnot\s+bots?\b[^\n]{0,30}\bfake\s+users\b|\breal\s+people\b[^\n]{0,20}\breal\s+engagement\b|🔥\s*TRENDING\s*🔥/i;
const RULES = [
  // links to other chains' charts and launchpads, other groups and bots (Troya is Robinhood Chain only)
  [3, /dexscreener\.com\/(?!robinhood)|pump\.fun|birdeye\.so|dextools\.io|gmgn\.ai|photon-sol|axiom\.trade|bullx\.io|geckoterminal\.com\/(?!robinhood)|t\.me\/(?!troyaagent\b|troyasentry\b|trojantroya_bot\b)|telegram\.me\/|chat\.whatsapp\.com|discord\.gg\//i],
  // a Solana-style address (Troya never posts one)
  [3, /(?:^|[^A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{32,44}(?![A-Za-z0-9])/],
  // paid promotion, boosts, fake votes
  [3, /promot(?:e|ing|ion)\s+(?:for\s+)?(?:your|ur)\s+(?:project|token|coin)|professional\s+promotion|targeted\s+promotions?|reach\s+(?:genuine|real|active|organic)\s+(?:investors|holders|traders|buyers)|grow\s+(?:your|ur)\s+project|boost\s+(?:your|ur)\s+(?:token|project|coin)|(?:dex|trending)\s*(?:boost|rocket|vote)|rocket\W.{0,40}vote|buying\s+(?:volume|activity|pressure)\s+(?:of|from|up)|\bkols?\b.{0,60}(?:promot|reach|volume)|volume\s+bot|(?:cmc|coinmarketcap)\s+(?:trending|communit)|\d+\+?\s*(?:tg|telegram)\s+channels/i],
  // call channels, "insider" and signal sellers
  [3, /insider\s+(?:calls?|printing|plays?)|next\s+(?:call|play|gem)|(?:my|our)\s+(?:next\s+)?calls?\b|call(?:ed)?\s+(?:this|it)\s+(?:one\s+)?(?:privately|early|at)|called\s+privately|\bvip\s+(?:calls?|group|channel)|verified\s+scanners?|(?:good|quality|best|free)\s+signals|signals?\s+(?:group|channel)|catch(?:ing)?\s+(?:all\s+)?(?:the\s+)?runners|call\s+the\s+big\s+investors/i],
  // scams (also a ban at once, see SCAM)
  // "today is my birthday, giving out free SOL to the first 3 people to private me" (25 Nov 2026): free coins for a DM;
  // "I buy used Phantom wallets with trading history, 1 month old 0.5 SOL" (25 Nov 2026): buying wallets means buying seed phrases;
  // "Looking for a old solana wallet with enough transaction I pay 4 Sol for each dm me" (23 Dec 2026) got only a warning
  [3, /rug\s?pull.{0,80}(?:teach|learn|dm)|(?:teach|show)\s+you\s+how|recover\s+(?:your\s+)?(?:funds|wallet|crypto)|guaranteed\s+(?:profit|returns?)|investment\s+(?:manager|plan|account)|(?:giv(?:e|ing)\s+(?:out|away)|free)\s+[^\n]{0,30}?\b(?:sol|eth|btc|usdt|usdc|crypto|coins?|tokens?|airdrop|\$\d+)\b[^\n]{0,160}?\b(?:private|dm|pm|inbox|message|text|contact)\s+me\b|\b(?:first|1st)\s+\d{1,3}\s+(?:people|persons?|users?|members?)\s+(?:to|that|who)\s+(?:private|dm|pm|inbox|message|text)\s+me\b|\b(?:buy(?:ing)?|purchas\w*|sell(?:ing)?|pay(?:ing)?\s+for)\s+(?:your\s+)?(?:used|old|aged|empty|active|unused)?\s*(?:phantom|metamask|trust|solana|eth|evm|crypto|sol)?\s*wallets?\s+(?:with|that|which|for|\d)|\b(?:looking\s+for|need(?:ing)?|want(?:ing|ed)?|wtb|searching\s+for)\s+(?:an?\s+|some\s+)?(?:used|old|aged|unused)\s+(?:phantom|metamask|trust|solana|eth|evm|crypto|sol)?\s*wallets?\b[^\n]{0,120}?(?:\bpay(?:ing)?\b|\d+(?:\.\d+)?\s*(?:sol|eth|usdt|usdc)\b|\b(?:dm|pm|inbox|message)\s+me\b)|\bpay(?:ing)?\s+\d+(?:\.\d+)?\s*(?:sol|eth|usdt|usdc|\$)\s+(?:for\s+)?(?:each|per|a)\s+wallet\b/i],
  // gains brags: "106X", "(30K >1.1M)", "50k → 1.7m", "NOW AT $10M MC"
  [2, /\b\d{2,4}\s?x\b(?!\s*(?:lev|leverage|long|short))|\(\s*\d+(?:\.\d+)?\s*k\s*>\s*\d|\d+(?:\.\d+)?\s*k\s*(?:>|->|→|to)\s*\d+(?:\.\d+)?\s*m\b|\bnow\s+at\s+\$?\d/i],
  // private call groups bragging: "shared in my private at $12K, now at $541K", "called in private at 12k MC"
  [3, /\b(?:called|shared|posted|dropped|alerted|sent)\s+(?:it\s+|this\s+(?:one\s+)?)?(?:in|to)\s+(?:my|our|the)\s+(?:private|vip|alpha|premium|paid)\b|\b(?:called|shared)\s+in\s+private\b/i],
  [2, /profit\s+upon\s+profit|make\s+(?:a\s+)?profit\s+of|invested\s+\$\d+.{0,60}profit|(?:made|making)\s+\$?\d+k?\s+(?:from|in|off)\s|turned\s+\$\d+\s+into/i],
  [2, /\bd\.?\s?m\s+(?:me|now|👉|for)|\bd\.m\.?\s+me|\binbox\s+me|send\s+(?:me\s+)?a\s+dm|make\s+sure\s+you\s+follow|follow\s+(?:him|her)\b/i],
  [1, /\bprinting\b|\bmilestone\b|don.?t\s+miss\s+(?:out|it)|\bgem\b|\b100x\b|\bmoon(?:ing|shot)?\b/i],
  // blacklisted names and service pitches: listing, trending, vote and boost sellers the group asked to keep out
  [3, BLACKLIST],
  [3, SERVICES],
  [3, LISTING],
  // fake migrations and look-alike bots (also a ban at once, see severeOf)
  [3, IMPOSTOR],
  [2, DM_ASK],
  [2, PRIVATE_CHAT],
  [3, PARTNERSHIP],
  // a "private holders group" you join by messaging the poster, and "early positioning: reach out to me" (18 Nov)
  [3, /\b(?:holders?|vip|private|alpha|insiders?|whales?)\s+(?:group|chat|channel)\b[^\n]{0,240}?\b(?:send|message|dm|pm|text|inbox|contact)\s+me\b|\b(?:send|message|dm|pm|text|contact)\s+me\b[^\n]{0,120}?\b(?:get you added|add you|added to (?:the|our) group|invite you)\b/i],
  [3, /\b(?:reach out|dm|message|pm|text|contact|write)\s+(?:to\s+)?me\b[^\n]{0,80}?\b(?:early|positioning|whitelist|allocation|presale|private sale|initiative)\b|\b(?:early\s+positioning|whitelist|allocation|presale|private sale)\b[^\n]{0,160}?\b(?:reach out|dm|message|pm|contact|write)\s+(?:to\s+)?me\b/i],
  // raid and engagement services ("team of 50+ organic raiders", "we help projects gain visibility and engagement")
  [3, /\b(?:raiders?|raid(?:ing)?\s+(?:team|squad|group|service))\b[^\n]{0,90}\b(?:visibility|engagement|exposure|growth|projects?)\b|\bwe\s+help\s+(?:your\s+)?projects?\s+(?:gain|get|grow|reach|boost)\b|\b(?:organic|real)\s+(?:blue\s?tick|verified)\s+(?:raiders?|accounts|engagement)\b/i],
  [2, HOLDINGS_BAIT],
  // "follow up this OG on tg space for bigger buys", "join now, whales are part of ansem, let's get more eyes" (25 Nov 2026):
  // sending members to an outside group, space or caller
  [3, /\b(?:follow|join)\b[^\n]{0,60}\b(?:tg|telegram|x|twitter)?\s*spaces?\b[^\n]{0,40}\b(?:buys?|calls?|entry|alpha|gems?)\b|\bjoin\s+now\b[^\n]{0,80}\b(?:whales?|alpha|calls?|eyes|vip|group)\b|\blet'?s?\s+get\s+more\s+eyes\b|\b(?:join|follow)\b[^\n]{0,30}\b(?:og|alpha|caller|whales?)\b[^\n]{0,40}\b(?:buys?|calls?|gems?|entry|entries)\b|\braid\s+(?:leader|community|communities|army)\b|\b(?:dedicated|active|our|my)\s+shill(?:ing)?\s+(?:team|army|squad|group)\b|\bblue\s?tick\b[^\n]{0,40}\b(?:inbox|verification|raid)|\blet'?s?\s+get\s+more\s+(?:whales?|degens?|chads?|buyers?)\s+eyes\b|\bwhales?\s+(?:are\s+|is\s+)?(?:part\s+of|from|with)\s+[a-z]+\b[^\n]{0,60}\b(?:send|easy|\d+\s*[mk]\b)|\blet'?s?\s+send\s+(?:it\s+)?(?:easy\s+)?(?:to\s+)?\d+\s*[mk]\b|\braid\s+here\s+chads\b|\b(?:legend|og|caller)\s+(?:did|made)\s+(?:a\s+)?(?:great|good|huge|nice)\s+call\b/i],
  // ^ 26 Nov 2026: "Legend did a great call @xtanosCalls", "raid here chads let get more whales eyes", "whales are part of ansem let send easy 2m" 
  // words spelled out letter by letter to slip past filters ("it's a f a r m", "r u g", "s c a m"): nobody does that by
  // accident (18 Nov: a new account posted it twice after being asked to show its proof in public)
  [3, /(?:^|[^a-z])(?:f[\s.*_-]+a[\s.*_-]+r[\s.*_-]+m|r[\s.*_-]+u[\s.*_-]+g|s[\s.*_-]+c[\s.*_-]+a[\s.*_-]+m|h[\s.*_-]+o[\s.*_-]+n[\s.*_-]+e[\s.*_-]+y)(?:[^a-z]|$)/i],
];

// how promotional a text reads: rule weights plus other people's @handles and other coins' tickers when they come with it
const SCAM = RULES[4][1];
// gains talk ("100x", "moon", "gem") about Troya itself is a member cheering, not a call channel (18 Nov: "Community is
// growing $TROYA next 100x 🚀" was removed); it still counts when another coin, another @handle or a link comes with it
const GAINS = RULES.find(([, re]) => re.source.startsWith("\\b\\d{2,4}\\s?x\\b"))?.[1];
const HYPE = RULES.find(([, re]) => re.source.startsWith("\\bprinting\\b"))?.[1];
// "We are re.launching the t0kens to a V2 t0kens with clean ca ... swap your old t0ken to get new air.drop, D.m now"
// (26 Nov 2026, "LULU Coin"): dots and zeros inside words slip past the rules, so a fake relaunch that asks for a DM is
// read once more with them taken out. Weight 6: a ban at once (severeOf).
const deob = (x) => fold(x).replace(/(?<=[a-z])[.\u00b7*_](?=[a-z])/gi, "").replace(/(?<=[a-z])0|0(?=[a-z])/gi, "o").replace(/(?<=[a-z])1(?=[a-z])/gi, "i").replace(/(?<=[a-z])3(?=[a-z])/gi, "e");
const RELAUNCH_DM = /\b(?:re-?launch\w*|re-?deploy\w*|v2\s+tokens?|tokens?\s+v2|migrat\w*|swap\s+(?:your\s+)?old\s+tokens?|new\s+airdrop|clean\s+ca|claim\s+(?:your\s+)?(?:new\s+)?tokens?)\b[^]{0,900}?\b(?:dm|d\s?m|inbox|pm|message\s+(?:me|us|admin)|hit\s+(?:me|us)\s+up|text\s+me|contact\s+(?:me|us|admin)|send\s+(?:me|us)\b[^\n]{0,40}\b(?:tx|trans?act[il1]on|txn)\s*(?:hash|id|link)|(?:tx|trans?act[il1]on|txn)\s*hash\s+of\s+your\s+purchase)\b/i;
// 28 Nov 2026 ("I'd Liam"): "we will be redeploying CA ... allocating our holders / snapshot / airdrop", or a refund promise
// "holders will receive 75% of total invested back": a fake relaunch even without a DM ask. Admins are never screened.
const REDEPLOY_ALLOC = /\b(?:re-?deploy\w*|re-?launch\w*)\s+(?:the\s+|our\s+|a\s+new\s+|new\s+)?(?:ca|contract|token|project)\b[^]{0,500}?\b(?:allocat\w*|a[il1]rdrop\w*|snapshots?|refund\w*|compensat\w*|dead\s+wallets)\b|\breceive\s+\d{1,3}\s*%\s+of\s+(?:the\s+)?(?:total|what|their|your)\s+(?:amount\s+)?(?:[il1]nvested|[il1]nvestment|purchase|buy)\b/i;
export function score(text) {
  const t = fold(text);
  if (!t.trim()) return 0;
  if (RELAUNCH_DM.test(deob(text)) || REDEPLOY_ALLOC.test(deob(text))) return 6;
  const handles = [...t.matchAll(/@([A-Za-z0-9_]{4,32})/g)].map((x) => x[1]).filter((h) => !OWN_HANDLES.test(h));
  const tickers = [...t.matchAll(/\$([A-Za-z][A-Za-z0-9]{1,11})\b/g)].map((x) => x[1]).filter((x) => !MAJORS.test(x));
  const cheer = /\btroya\b/i.test(t) && !handles.length && !tickers.length && !/https?:\/\/|\bt\.me\/|\bwww\./i.test(t);
  let s = 0;
  for (const [w, re] of RULES) if (!(cheer && (re === GAINS || re === HYPE)) && re.test(t)) s += w;
  if (handles.length) s += s >= 1 || /\bcalls?\b|\bdm\b|follow|boost|signal|vip/i.test(t) ? 3 : 0;
  if (tickers.length && s >= 1) s += 1;
  if (shillsContract(text)) s += 3;
  return s;
}
// another coin's contract with a call to buy it (10 Dec 2026: "Sell everything now.. It's going to zero Guys.. Sell and buy
// this token below 0xB9d3…" scored 0 and stayed up). A contract posted on its own, or asked about ("check this", "is it
// safe?", "should I buy this?"), is a Troya Check question and is never touched
const BUY_CALL = /\b(?:buy|ape|aping|load\s+up|get\s+in(?:to)?|switch\s+to|move\s+(?:in)?to|rotate\s+(?:in)?to)\b[^\n]{0,60}\b(?:this|it|here|below|now|token|coin|ca)\b|\bsell\s+(?:everything|all|troya|this|now)\b[^\n]{0,120}\bbuy\b/i;
const ASKING = /\?|\b(?:check|checked|safe|legit|scam|rug|honeypot|thoughts|opinion|should\s+i|is\s+(?:this|it)|anyone)\b/i;
let ownCa = null;
function shillsContract(text) {
  const t = String(text || "");
  const cas = [...t.matchAll(/0x[0-9a-fA-F]{40}\b/g)].map((x) => x[0].toLowerCase());
  if (!cas.length || ASKING.test(t) || !BUY_CALL.test(t)) return false;
  if (ownCa === null) ownCa = siteCa().toLowerCase();
  return cas.some((c) => c !== ownCa);
}

// a forwarded message counts as an ad when it comes from a channel or chat that isn't ours
function foreignForward(m) {
  const o = m.forward_origin;
  if (!o || m.is_automatic_forward) return false;
  const id = String(o.chat?.id ?? o.sender_chat?.id ?? "");
  if (id && (OWN_CHATS.has(id) || id === String(m.chat.id))) return false;
  if (o.sender_user?.is_bot && OWN_HANDLES.test(o.sender_user.username || "")) return false;
  return o.type === "channel" || o.type === "chat";
}
const body = (m) => String(m?.text || m?.caption || "");
export const verdict = (m) => (foreignForward(m) ? 3 + score(body(m)) : score(body(m)));

/* ---------- rules text (/rules and the pinned post) ---------- */
function siteCa() {
  try { return (readFileSync(new URL("../public/config.js", import.meta.url), "utf8").match(/\bca:\s*"(0x[0-9a-fA-F]{40})"/) || [])[1] || ""; } catch { return ""; }
}
export function rulesText(ca = siteCa()) {
  return `<b>Troya Agent group rules</b>

This group is for Troya Agent only: the project, its progress and the team building it. Troya is built on Robinhood Chain and works inside its ecosystem, and the team ships carefully, one tested step at a time.

1. Stay on topic: Troya Agent, Robinhood Chain and what is being built around it.
2. No promotion of other coins: no call channels, signal groups, "100x" brags or forwarded ads.
3. No paid-promotion, boost, vote, volume or listing offers. The team does not take them in this chat.
4. No scams, no links to other groups or bots, no asking people to DM you, send funds or share a seed phrase.
5. Admins never DM first. Anyone who does is not the team.
6. The only official $TROYA contract on Robinhood Chain:
<code>${ca}</code>
Ignore any other address.
7. Be decent to each other, and check any coin with Troya Gate before you trade it.

<b>How it is enforced</b>
A message that breaks rules 2 to 4 is removed and you get a warning. A second one, or anything plainly spam or a scam, is a ban. See something like it? Reply <code>/report</code> to the message.

Official links: troya.codes · x.com/Troyaagent · t.me/troyasentry`;
}

/* ---------- state: admins (cached), strikes, people caught recently, reports ---------- */
const adminCache = new Map();   // chat → { at, ids:Set }
async function admins(tg, chat) {
  const c = adminCache.get(chat);
  if (c && Date.now() - c.at < 10 * 60e3) return c.ids;
  const r = await tg("getChatAdministrators", { chat_id: chat }).catch(() => null);
  const ids = new Set((r?.result || []).map((a) => a.user.id));
  if (r?.ok) adminCache.set(chat, { at: Date.now(), ids });
  return ids;
}
const strikes = new Map();      // `${chat}:${user}` → offence times in the last 24 hours
const caught = new Map();       // `${chat}:${user}` → until (ms): right after a warning, more promo is the second strike
const reports = new Map();      // `${chat}:${msg}` → Set of reporter ids
const STRIKE_MS = 24 * 3600e3, FLAG_MS = 30 * 60e3;
// strikes survive a restart (24 Nov 2026: a promoter warned in the morning came back after several deploys and was
// counted as a first offence again): kept in data/mod-strikes.json, last 24 hours only
const STRIKES_FILE = process.env.DATA_DIR ? `${process.env.DATA_DIR}/mod-strikes.json` : new URL("../data/mod-strikes.json", import.meta.url);
try {
  const saved = JSON.parse(readFileSync(STRIKES_FILE, "utf8"));
  for (const [k, list] of Object.entries(saved || {})) { const l = (Array.isArray(list) ? list : []).filter((t) => Date.now() - t < STRIKE_MS); if (l.length) strikes.set(k, l); }
} catch { /* no file yet */ }
function saveStrikes() {
  try { writeFileSync(STRIKES_FILE, JSON.stringify(Object.fromEntries([...strikes].map(([k, l]) => [k, l.filter((t) => Date.now() - t < STRIKE_MS)]).filter(([, l]) => l.length)))); } catch { /* best effort */ }
}
function strike(key) {
  const now = Date.now();
  const list = (strikes.get(key) || []).filter((t) => now - t < STRIKE_MS);
  list.push(now); strikes.set(key, list);
  if (strikes.size > 2000) strikes.delete(strikes.keys().next().value);
  caught.set(key, now + FLAG_MS);
  saveStrikes();
  return list.length;
}

const del = (tg, chat, id) => tg("deleteMessage", { chat_id: chat, message_id: id }).catch(() => null);
async function brief(tg, chat, text, ms = 20000) {
  const r = await tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_notification: true, link_preview_options: { is_disabled: true } }).catch(() => null);
  const id = r?.result?.message_id;
  if (id) setTimeout(() => del(tg, chat, id), ms).unref?.();
}
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const who = (u) => esc(String(u?.first_name || u?.username || "someone").slice(0, 32));

async function ban(tg, chat, user, why) {
  const r = await tg("banChatMember", { chat_id: chat, user_id: user.id, revoke_messages: true }).catch(() => null);
  console.log(`[mod] ban ${user.id} (${why}) ${r?.ok ? "ok" : r?.description || "failed"}`);
  if (r?.ok) await brief(tg, chat, `${who(user)} was banned for spam.`, 30000);
  return !!r?.ok;
}
// one offence: remove it, then warn, or ban when it is the second inside 24 hours or plainly spam
async function offence(tg, chat, msgId, user, { severe = false, why = "", pitch = false } = {}) {
  await del(tg, chat, msgId);
  const n = strike(`${chat}:${user.id}`);
  console.log(`[mod] removed ${msgId} from ${user.id} (${why}, strike ${n}${severe ? ", severe" : ""})`);
  if (severe || n >= 2) return ban(tg, chat, user, why);
  await brief(tg, chat, pitch
    ? `${who(user)}, this is a warning: Troya does not take promo, collab or DM offers, so they are not allowed here. Next time is a ban. Group rules: /rules`
    : `${who(user)}, this is a warning: promotions, calls and ads for other coins are not allowed here. Next time is a ban. Group rules: /rules`, 60000);
  return false;
}
const severeOf = (m, v) => v >= 6 || SCAM.test(fold(body(m))) || IMPOSTOR.test(fold(body(m))) || (fakeName(m.from) && v >= 2) || posesAsProject(m.from) || (foreignForward(m) && score(body(m)) >= 3);

// Regulars (28 Nov 2026): Roq, a long-time holder, was removed for "dex boost will work" (read as a boost seller) and then
// banned for a captionless screenshot right after that warning. Members with a history in the group (15+ messages, first
// seen 2+ days ago, from data/telegram-log.jsonl) are only acted on for the severe cases: scams, impostors, fake relaunches
// and look-alike names. Everything milder is left to the admins.
const LOG_FILE = process.env.DATA_DIR ? `${process.env.DATA_DIR}/telegram-log.jsonl` : null;
let regularsMemo = { at: 0, map: new Map() };
function regularsMap() {
  if (!LOG_FILE) return new Map();
  if (Date.now() - regularsMemo.at < 10 * 60_000) return regularsMemo.map;
  const map = new Map();
  try {
    for (const line of readFileSync(LOG_FILE, "utf8").split("\n")) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (!e?.uid || e.bot || /^\[(?:joined|left)\]$/.test(String(e.text || ""))) continue;
      const at = Date.parse(e.t || "") || 0;
      const r = map.get(e.uid) || { n: 0, first: at };
      r.n++; if (at && at < r.first) r.first = at;
      map.set(e.uid, r);
    }
  } catch {}
  regularsMemo = { at: Date.now(), map };
  return map;
}
export function isRegular(uid) {
  const r = regularsMap().get(Number(uid)) || regularsMap().get(String(uid));
  return !!r && r.n >= 15 && Date.now() - r.first >= 2 * 86400_000;
}

export async function screen(m, tg, me) {
  const chat = m.chat?.id;
  if (!chat || !m.from || m.from.is_bot) return false;
  if (m.sender_chat && (String(m.sender_chat.id) === String(chat) || OWN_CHATS.has(String(m.sender_chat.id)))) return false;   // anonymous admin / our channel
  const adm = await admins(tg, chat);
  const isAdm = adm.has(m.from.id);
  if (!isAdm && posesAsProject(m.from)) {
    await del(tg, chat, m.message_id);
    console.log(`[mod] removed ${m.message_id} from ${m.from.id} (name poses as Troya)`);
    await ban(tg, chat, m.from, "name poses as Troya");
    return true;
  }
  const mine = (at) => !at || at.toLowerCase() === String(me?.username || "").toLowerCase();

  // /report (also /spam, and /ban from members): reply to the message you want checked. An admin's /ban bans at once.
  const cmd = /^\/(report|spam|ban)(?:@([A-Za-z0-9_]+))?\b/i.exec(body(m).trim());
  if (cmd && mine(cmd[2])) {
    await del(tg, chat, m.message_id);
    const t = m.reply_to_message;
    if (!t || !t.from) { await brief(tg, chat, `Reply <code>/report</code> to the message you want removed.`); return true; }
    if (t.from.is_bot || adm.has(t.from.id) || t.from.id === m.from.id) return true;
    if (isAdm && cmd[1].toLowerCase() === "ban") { await del(tg, chat, t.message_id); await ban(tg, chat, t.from, `admin /ban by ${m.from.id}`); return true; }
    const rk = `${chat}:${t.message_id}`;
    if (!reports.has(rk)) import("./community.mjs").then((c) => c.addFromTelegram({ kind: "scam", text: "Reported in the group", from: m.from, chat: m.chat, reported: { ...t.from, text: body(t) } })).catch(() => {});
    const set = reports.get(rk) || new Set(); set.add(m.from.id); reports.set(rk, set);
    if (reports.size > 500) reports.delete(reports.keys().next().value);
    const v = verdict(t), flagged = (caught.get(`${chat}:${t.from.id}`) || 0) > Date.now();
    if (isAdm || v >= 2 || flagged || set.size >= 2 || posesAsProject(t.from)) {
      const banned = await offence(tg, chat, t.message_id, t.from, { severe: severeOf(t, v), why: `report by ${m.from.id}` });
      if (!banned) await brief(tg, chat, `Removed. Thanks for the report, ${who(m.from)}.`);
    } else {
      await brief(tg, chat, `Noted, ${who(m.from)}. It goes as soon as one more member reports it.`);
    }
    return true;
  }
  if (isAdm) return false;
  // a regular: only the severe cases (a scam, an impostor, a fake relaunch); never the "again right after a warning" rule
  if (isRegular(m.from.id)) {
    const vr = verdict(m);
    if (severeOf(m, vr)) { await offence(tg, chat, m.message_id, m.from, { severe: true, why: `severe, from a regular (score ${vr})` }); return true; }
    return false;
  }
  if (promoName(m.from)) { await offence(tg, chat, m.message_id, m.from, { why: "name advertises its bio" }); return true; }

  const v = verdict(m);
  const flagged = (caught.get(`${chat}:${m.from.id}`) || 0) > Date.now();
  // just warned: more promo (or a forwarded or captionless post) is the second strike; a plain chat line still goes through
  if (flagged && (v >= 2 || foreignForward(m) || (!body(m).trim() && (m.photo || m.video || m.animation || m.document)))) {
    await offence(tg, chat, m.message_id, m.from, { severe: true, why: "again right after a warning" });
    return true;
  }
  if (flagged && v >= 1) { await del(tg, chat, m.message_id); return true; }
  if (v < 3 && !(v >= 2 && fakeName(m.from)) && pitchAsk(body(m))) { await offence(tg, chat, m.message_id, m.from, { why: "promo, collab or DM pitch", pitch: true }); return true; }
  if (v >= 3 || (v >= 2 && fakeName(m.from))) { await offence(tg, chat, m.message_id, m.from, { severe: severeOf(m, v), why: foreignForward(m) ? "forwarded ad" : fakeName(m.from) && v < 3 ? `score ${v}, name poses as the team` : `score ${v}` }); return true; }
  return false;
}
