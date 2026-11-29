/**
 * Decides whether an element/form is too dangerous to touch on someone else's app.
 * Enforced in CODE after any planner (rule-based or AI), so a prompt-injected page can't talk the AI past it.
 */
const DANGEROUS = new RegExp([
  // English
  'delete', 'remove', 'destroy', 'erase', 'wipe', '\\bdrop\\b', 'terminate', 'deactivate', 'disable account', 'close (my )?account',
  'cancel (my )?(subscription|order|plan|account|booking|membership)', 'unsubscribe', 'log ?out', 'sign ?out', 'log off',
  '\\bpay\\b', 'pay now', 'payment', 'purchase', '\\bbuy\\b', 'checkout', 'place order', 'confirm order', 'transfer', 'send money', 'withdraw', 'donate',
  '\\binvite\\b', '\\bsend\\b', '\\bshare\\b', 'publish', '\\bpost\\b', 'broadcast', 'reset', 'revoke', '\\bban\\b', '\\bblock\\b', 'archive',
  'approve', 'reject', 'refund', 'empty (trash|cart)', 'factory', 'rotate (key|secret)', 'regenerate',
  '\\bconfirm', '\\byes\\b', '^\\s*ok\\s*$', "i'm sure", 'i am sure', 'proceed', '\\bleave\\b', 'disconnect', 'unlink', '\\bclear\\b', 'discard', '\\bkick', 'downgrade', 'upgrade',
  'submit (order|payment|application|claim)', 'place (bid|order)', '\\bbid\\b', '\\bbook\\b', 'book now', 'reserve', '\\bsubscribe', 'mark all', 'unfollow', '\\bfollow\\b', 'charge', 'reply', '\\bmessage\\b',
  'request (a )?refund', 'deactivate', 'suspend', 'uninstall', 'revert', 'rollback', 'merge', 'deploy', 'restart', 'shut ?down', 'overwrite', 'replace all', 'mass', 'bulk',
  'जी हाँ', 'हाँ', 'पुष्टि', 'छोड़', 'सदस्यता',
  // Hindi
  'हटा', 'मिटा', 'डिलीट', 'भुगतान', 'पेमेंट', 'खरीद', 'लॉग ?आउट', 'रद्द', 'भेजें', 'भेजो', 'ट्रांसफर', 'निकाल',
  // Spanish / Portuguese / French / German / Italian
  'eliminar', 'borrar', 'excluir', 'apagar', 'supprimer', 'effacer', 'löschen', 'entfernen', 'cancella', 'elimina',
  'pagar', 'payer', 'bezahlen', 'paga', 'comprar', 'acheter', 'kaufen', 'compra',
  'cerrar sesi', 'sair', 'déconnexion', 'abmelden', 'esci', 'cancelar', 'annuler', 'kündigen', 'enviar', 'envoyer', 'senden', 'invia',
  // icon / class hints
  'trash', '\\bbin\\b', 'danger', 'destructive', 'fa-times', 'icon-close-account',
].join('|'), 'i');

export interface ElementInfo { label: string; /** ALL text sources joined (visible text, aria-label, value, placeholder): a hidden aria-label must not mask a visible 'Delete'. */ allText?: string; title?: string; className?: string; id?: string; name?: string; testId?: string; formAction?: string; tag?: string; type?: string; }

/** True when the element should NOT be clicked/submitted. Unlabeled buttons count as dangerous (icon-only = unknown). */
export function isDangerous(e: ElementInfo): boolean {
  const text = [e.label, e.allText, e.title, e.className, e.id, e.name, e.testId, e.formAction].filter(Boolean).join(' ');
  // Bare confirmations are usually the 2nd step of something destructive ("Delete project?" -> OK)
  if ([e.label, ...(e.allText ?? '').split('|')].some(t => /^\s*(ok|okay|yes|y|sure|confirm|continue anyway|हाँ|ठीक है|sí|oui|ja)\s*[.!]?\s*$/i.test(t ?? ''))) return true;
  const clickable = e.tag === 'button' || e.type === 'submit' || e.type === 'button' || e.tag === 'a';
  if (clickable && !(e.label ?? '').trim() && !(e.allText ?? '').trim() && !(e.title ?? '').trim()) return true;
  return DANGEROUS.test(text);
}

/** Text given to an LLM from the page is DATA: strip newlines/control chars and length so it can't pose as instructions. */
export function untrustedLabel(s: string, max = 60): string {
  return s.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').replace(/[<>{}`]/g, '').trim().slice(0, max);
}

/** URL verbs that mean "this request changes something", wherever they appear in path or query. */
const URL_WRITE_VERBS = /\b(delete|del|remove|destroy|erase|wipe|purge|drop|truncate|archive|unarchive|close|cancel|terminate|deactivate|disable|enable|revoke|leave|kick|ban|block|unblock|reset|approve|reject|confirm|pay|checkout|purchase|buy|order|transfer|withdraw|refund|send|invite|share|publish|unpublish|post|create|insert|add|update|edit|save|set|toggle|like|unlike|follow|unfollow|subscribe|unsubscribe|vote|rate|mark|move|rename|merge|deploy|restart|logout|signout|log out|sign out|import|upload|sync|execute|exec|run|trigger|charge)\b/i;

/**
 * Does a URL look like it changes server state, even though it might be a GET?
 * Method overrides (?_method=DELETE, X-HTTP-Method-Override), write verbs in path/query (/items/7/archive, ?action=remove),
 * GraphQL mutations in the query string.
 */
export function urlLooksDangerous(url: string, headers: Record<string, string> = {}): boolean {
  let u: URL; try { u = new URL(url); } catch { return true; }
  // ANY header or query parameter whose name mentions "method"/"verb" (x-method, x-http-method-override, _method, httpMethod...)
  const overrides = [...Object.entries(headers).filter(([k]) => /method|verb/i.test(k)).map(([, v]) => v),
    ...[...u.searchParams.entries()].filter(([k]) => /^_?(http_?)?(method|verb)$/i.test(k)).map(([, v]) => v)];
  if (overrides.some(v => v && !/^\s*(get|head|options)\s*$/i.test(v))) return true;
  if (/^\s*mutation\b/i.test(u.searchParams.get('query') ?? '')) return true;
  // Malformed escapes (%zz) must never crash anything: decode what we can; if it can't be decoded, FAIL CLOSED (treat as a write).
  let path: string;
  try { path = decodeURIComponent(u.pathname); } catch { return true; }
  const words = (path + ' ' + [...u.searchParams.entries()].flat().join(' ')).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[\/_\-.=&?+,;:]+/g, ' ');
  return URL_WRITE_VERBS.test(words) || DANGEROUS.test(words);
}

/** A link is dangerous if its text or its URL says so ("/projects/7/delete", "Close account"). */
export function linkIsDangerous(href: string, text: string): boolean {
  return urlLooksDangerous(href) || isDangerous({ label: text || 'link', allText: text, tag: 'link' });
}

/**
 * Safe mode only clicks things whose purpose is clearly read-only. Labels like Save/Apply/Go/OK/Submit are NOT
 * read-only (they usually write), so they're left alone unless --aggressive.
 */
const READ_ONLY = /^\s*(search|find|filter|filters|sort( by)?|apply filters?|clear filters?|show( more| less| all| details)?|view( more| all| details)?|more|less|load more|see (more|all)|expand|collapse|details|open|preview|next|previous|prev|back|page \d+|\d+|first|last|tab|menu|help|faq|info|about|toggle (menu|navigation|sidebar)|close( dialog| menu| modal)?|×|✕|dismiss|cancel|got it|zoom( in| out)?|refresh|reload|print view|grid( view)?|list( view)?|खोजें|आगे|पीछे|और देखें|buscar|rechercher|suchen|mehr)\s*$/i;
export function isReadOnlyAction(e: ElementInfo & { role?: string; inForm?: boolean; formMethod?: string; ariaExpanded?: string | null }): boolean {
  if (isDangerous(e)) return false;
  if (e.role === 'tab' || e.ariaExpanded != null) return true;            // tabs, accordions, dropdown toggles
  if (e.tag === 'a') return true;                                         // links are GET navigation (destination checked separately)
  const label = (e.label || e.title || '').trim();
  if (!READ_ONLY.test(label)) return false;
  // a read-only label on a submit button of a POST form is still a write
  if (e.inForm && (e.type === 'submit' || (e.tag === 'button' && !e.type)) && e.formMethod && e.formMethod.toLowerCase() !== 'get') return false;
  return true;
}

/** The safe-mode rule, applied at the proxy to every request from every browser channel. Returns why it's blocked, or null. */
export function safeModeVerdict(method: string, url: string, headers: Record<string, string>): string | null {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return 'write method';
  if (/^websocket$/i.test(headers.upgrade ?? '')) return 'WebSockets can carry writes';
  if (urlLooksDangerous(url, headers)) return 'looks like a write';
  return null;
}
