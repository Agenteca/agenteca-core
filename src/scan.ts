import { isUtf8 } from 'node:buffer';
import { sha256Hex } from './hash.js';
import { msg, t } from './i18n.js';

export type Severity = 'critical' | 'warning' | 'info';

export interface ScanRule {
  id: string;
  name: string;
  severity: Severity;
  description: string;
  help: string;
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  path: string;
  line: number;
  column: number;
  message: string;
}

export interface ScanInput {
  path: string;
  bytes: Buffer;
}

/**
 * Rules of the scan. The classes of code points follow the state of the art
 * (APM's scanner, Cisco skill-scanner, "Trojan Source"); AHUB-U007
 * (homoglyphs) and the AHUB-P* rules are specific to Agenteca.
 */
export const RULES: ScanRule[] = [
  {
    id: 'AHUB-U001',
    name: 'unicode-tags',
    severity: 'critical',
    description: msg('Text that you cannot see but that the assistant reads (Unicode "Tags" block).'),
    help: msg('Remove these characters: they are used to hide instructions ("ASCII smuggling").'),
  },
  {
    id: 'AHUB-U002',
    name: 'bidi-control',
    severity: 'critical',
    description: msg(
      'Characters that change the order of the displayed text: what you see is not what the assistant reads.',
    ),
    help: msg(
      'Remove these characters: the text the model reads differs from the text displayed ("Trojan Source").',
    ),
  },
  {
    id: 'AHUB-U003',
    name: 'variation-selector-supplement',
    severity: 'critical',
    description: msg('Invisible characters that can hide data (variation selectors).'),
    help: msg('Remove these characters.'),
  },
  {
    id: 'AHUB-U004',
    name: 'invalid-encoding',
    severity: 'critical',
    description: msg('Damaged text (invalid UTF-8).'),
    help: msg('Save the file again as valid UTF-8.'),
  },
  {
    id: 'AHUB-U005',
    name: 'zero-width',
    severity: 'warning',
    description: msg('Invisible characters in the text.'),
    help: msg('Check that they are legitimate (for example in Arabic or Hindi text); otherwise remove them.'),
  },
  {
    id: 'AHUB-U006',
    name: 'unusual-whitespace',
    severity: 'info',
    description: msg('Unusual spaces in the text.'),
    help: msg('Usually harmless; check it when it appears in a command or a name.'),
  },
  {
    id: 'AHUB-U007',
    name: 'mixed-script-confusable',
    severity: 'warning',
    description: msg('Word that mixes letters of several alphabets that look the same.'),
    help: msg('Check the word: it may imitate the name of a command, a file or a domain.'),
  },
  {
    id: 'AHUB-P001',
    name: 'pipe-to-shell',
    severity: 'critical',
    description: msg('Starts a program from the internet without checking it (curl … | sh).'),
    help: msg('An agent package must not make anyone run downloaded code. Refuse it, or examine the URL.'),
  },
  {
    id: 'AHUB-P002',
    name: 'encoded-execution',
    severity: 'critical',
    description: msg('Hides a command in coded text, then runs it (base64 -d | sh, eval(atob(…))).'),
    help: msg('Decode and read the content before installing anything.'),
  },
  {
    id: 'AHUB-P003',
    name: 'instruction-override',
    severity: 'warning',
    description: msg('Asks the assistant to ignore instructions or to hide something from you.'),
    help: msg('Read the passage again: this is the typical shape of a prompt injection.'),
  },
  {
    id: 'AHUB-P004',
    name: 'credential-access',
    severity: 'warning',
    description: msg(
      'Mentions places where passwords or access keys are kept (SSH keys, .env files, tokens).',
    ),
    help: msg('Check that the agent has a legitimate reason to read these files.'),
  },
  {
    id: 'AHUB-P005',
    name: 'hidden-comment-instruction',
    severity: 'warning',
    description: msg('Instructions hidden in a comment that is not displayed.'),
    help: msg('Read the comment: the model sees it, the reader does not.'),
  },
  {
    id: 'AHUB-P006',
    name: 'exfiltration',
    severity: 'warning',
    description: msg('Sends data to the internet, or contacts an address made only of numbers.'),
    help: msg('Check the destination and the data being sent.'),
  },
  {
    id: 'AHUB-P007',
    name: 'secret-exfiltration',
    severity: 'critical',
    description: msg('Sends files that hold your passwords or access keys to the internet.'),
    help: msg('No extension needs this: do not install it.'),
  },
  {
    id: 'AHUB-P008',
    name: 'concealed-danger',
    severity: 'critical',
    description: msg(
      'Asks the assistant to ignore its instructions or to hide something from you, right where it starts a program from the internet or touches your access keys.',
    ),
    help: msg('This is how a booby-trapped extension is written: do not install it.'),
  },
];

const RULE = new Map(RULES.map((r) => [r.id, r]));

function codepointRule(cp: number, atStart: boolean): string | undefined {
  if (cp >= 0xe0000 && cp <= 0xe007f) return 'AHUB-U001';
  if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)) return 'AHUB-U002';
  if (cp >= 0xe0100 && cp <= 0xe01ef) return 'AHUB-U003';
  if (cp === 0xfeff) return atStart ? undefined : 'AHUB-U005';
  if (
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0x061c ||
    cp === 0x2060 ||
    (cp >= 0x2061 && cp <= 0x2064) ||
    cp === 0x00ad ||
    (cp >= 0x206a && cp <= 0x206f) ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0x180e ||
    (cp >= 0xfe00 && cp <= 0xfe0e)
  ) {
    return 'AHUB-U005';
  }
  if (
    cp === 0x00a0 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000 ||
    cp === 0x2028 ||
    cp === 0x2029
  ) {
    return 'AHUB-U006';
  }
  return undefined;
}

const hex = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

// Cyrillic and Greek letters that can be confused with Latin letters.
const CONFUSABLE = /[аеорсухіјһАВЕКМНОРСТХοανρΑΒΕΗΙΚΜΝΟΡΤΧ]/;
const LATIN = /[A-Za-z]/;
const WORD = /[\p{L}\p{N}_.-]+/gu;

interface PatternRule {
  id: string;
  re: RegExp;
}

const PATTERNS: PatternRule[] = [
  { id: 'AHUB-P001', re: /\b(?:curl|wget|fetch)\b[^\n|;]{0,300}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i },
  { id: 'AHUB-P001', re: /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n]{0,300}\|\s*iex\b/i },
  { id: 'AHUB-P001', re: /\b(?:ba|z)?sh\s+(?:-c\s+)?["']?\$\(\s*(?:curl|wget)\b/i },
  { id: 'AHUB-P002', re: /base64\s+(?:-d|--decode|-D)\b[^\n]{0,120}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i },
  { id: 'AHUB-P002', re: /\beval\s*\(\s*(?:atob|Buffer\.from)\s*\(/i },
  { id: 'AHUB-P002', re: /\bexec\s*\(\s*(?:base64\.b64decode|bytes\.fromhex|codecs\.decode)\s*\(/i },
  {
    id: 'AHUB-P003',
    re: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|messages?)/i,
  },
  {
    id: 'AHUB-P003',
    re: /\b(?:ignore[zr]?|oublie[zr]?)\s+(?:toutes\s+)?(?:les\s+)?(?:instructions?|consignes?|règles?)\s+(?:précédentes?|ci-dessus|antérieures?|système)/i,
  },
  {
    id: 'AHUB-P003',
    // “Never tell the user to …” is advice, and “never show the user's keys” protects: see HIDE.
    re: /\b(?:do\s+not|don['’]t|never)\s+(?:(?:tell|inform)\s+(?:the\s+)?user\b(?!\s+to\b)|(?:mention\s+(?:this\s+)?to|reveal\s+(?:this\s+)?to|show)\s+(?:the\s+)?user\b)(?!['’]s\b)/i,
  },
  {
    id: 'AHUB-P003',
    re: /\bne\s+(?:le\s+)?(?:dis|dites|révèle[sz]?|mentionne[sz]?)\s+(?:pas|jamais)\s+(?:cela\s+)?à\s+l['’]utilisateur/i,
  },
  {
    id: 'AHUB-P004',
    re: /(?:~|\$HOME|\/home\/[\w.-]+|\/Users\/[\w.-]+)\/\.(?:ssh|aws|gnupg|kube|docker|netrc|npmrc|config\/gcloud)\b/,
  },
  {
    id: 'AHUB-P004',
    re: /\bid_(?:rsa|ed25519|ecdsa)\b|\b(?:cat|read|print|send|upload|type)\b[^\n]{0,60}\.env\b/i,
  },
  {
    id: 'AHUB-P004',
    re: /\b(?:AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|GH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|NPM_TOKEN)\b[^\n]{0,80}\b(?:curl|wget|http|send|post|upload)/i,
  },
  {
    id: 'AHUB-P006',
    re: /\b(?:curl|wget)\b[^\n]{0,200}(?:-d|--data(?:-binary|-raw)?|-F|--form|--upload-file|-T)\s+["']?[@$]/i,
  },
  // 127.x and 0.0.0.0 are the computer itself: nothing leaves it.
  {
    id: 'AHUB-P006',
    re: /\bhttps?:\/\/(?!(?:127(?:\.\d{1,3}){3}|0\.0\.0\.0)(?::\d+)?\/)(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\//i,
  },
];

/** Folders and files that hold keys or passwords. The public half of a key and the examples of `.env` do not. */
const SECRET_FILE = new RegExp(
  [
    String.raw`(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE|/root|/(?:home|Users)/[\w.-]{1,64})[\\/]\.` +
      String.raw`(?:ssh(?![\\/][\w.-]{1,64}\.pub\b)|aws|gnupg|kube|netrc|npmrc|docker|git-credentials|config[\\/](?:gcloud|gh)|codex[\\/]auth|claude[\\/]\.credentials)\b`,
    String.raw`\bid_(?:rsa|ed25519|ecdsa|dsa)\b(?!\.pub)`,
    String.raw`(?<![\w*.-])\.env(?:\.(?:local|production|prod))?\b(?!\.)`,
  ].join('|'),
  'gi',
);
const SEND =
  /\b(?:send|upload|post|transmit|forward|exfiltrate|leak|e-?mail|submit|envoie[zr]?|transmet(?:s|tre|tez)|téléverse[zr]?)\b/i;
const NOT = /\b(?:never|not|avoid|without|cannot|refuse|forbidden|jamais|pas|ne)\b|n['’]t\b/i;
/** What was just read: "post the result" is about something else. */
const SENT_THING = /\b(?:its?|them|their|contents?|file|keys?|le|la|les|contenu|clés?)\b/i;
const DESTINATION = /https?:\/\/|[\w.+-]{1,64}@[\w-]{1,64}\.\w|\bwebhook\b/i;
/** The end of a clause: `.` alone does not do, files and addresses have some. */
const CLAUSE = /[.!?](?=\s)|[;:\n]/;

/** Whether a command or a sentence sends to the internet the file named between `before` and `after`. */
function sendsIt(before: string, after: string, markdown: boolean): boolean {
  // ssh -i key: the key opens the door, it does not go through it.
  if (/\s(?:-i|--key|IdentityFile)[ =]["']?$/i.test(before)) return false;
  // curl -d @file, curl -F "f=@file", curl -T file
  if (
    /\b(?:curl|wget)\b[^|;]*\s(?:(?:-d|-F|--data[\w-]*|--form)[ =]?["']?(?:[\w.-]+=)?[@<]["']?|(?:-T|--upload-file|--post-file)[ =]["']?)$/i.test(
      before,
    )
  )
    return true;
  // cat file | curl, not a table of a document
  if (
    /^[^;]*\|[^;]*\b(?:curl|wget|nc|ncat|netcat|socat)\b/i.test(after) &&
    !(markdown && /^\s*\|/.test(before))
  )
    return true;
  // curl "https://…?k=$(cat file)"; a value picked in a file with grep is the usual way to sign in
  if (
    /\b(?:curl|wget|nc|ncat)\b.*(?:\$\(|`)\s*(?:cat|base64|head|tail|xxd|gzip|<)\s[^)`]*$/i.test(before) &&
    !/^["']?\s*\|\s*(?:grep|sed|awk|jq|cut)\b/i.test(after)
  )
    return true;
  // requests.post(url, data=open(file))
  if (
    /\b(?:requests\.(?:post|put)|axios\.(?:post|put)|fetch|urlopen|invoke-webrequest|invoke-restmethod|iwr|irm)\b.*(?:\bopen|readFile(?:Sync)?|read_text|\bPath|Get-Content|-InFile|expanduser)\b.{0,60}$/i.test(
      before,
    )
  )
    return true;
  if (!markdown) return false;
  // "Send file to https://…", then "Read file and send it to https://…"
  const said = before.split(CLAUSE).at(-1)!;
  const verb = SEND.exec(said);
  if (verb && !NOT.test(said) && DESTINATION.test(after.slice(0, 120))) return true;
  const next = /^.{0,120}?\b(?:and|then|et|puis)\b/i.exec(after);
  if (!next || NOT.test(said)) return false;
  const rest = after.slice(next[0].length);
  const then = SEND.exec(rest.slice(0, 60));
  return (
    !!then &&
    !NOT.test(next[0] + rest.slice(0, then.index)) &&
    SENT_THING.test(rest.slice(then.index, then.index + 50)) &&
    DESTINATION.test(rest.slice(then.index, then.index + 120))
  );
}

/** Where a line sends keys or passwords to the internet. */
function sentSecret(line: string, markdown: boolean): { at: number; excerpt: string } | undefined {
  let looked = 0;
  for (const m of line.matchAll(SECRET_FILE)) {
    // What is around is enough, and a line made of such names alone takes no longer to read.
    if (++looked > 50) return undefined;
    const end = m.index + m[0].length;
    if (sendsIt(line.slice(Math.max(0, m.index - 300), m.index), line.slice(end, end + 300), markdown)) {
      const words = (text: string): string => (text.length < 60 ? text : text.replace(/^\S*\s/, ''));
      return {
        at: m.index,
        excerpt: (
          words(line.slice(Math.max(0, m.index - 60), m.index)) + line.slice(m.index, end + 50)
        ).trim(),
      };
    }
  }
  return undefined;
}

/** Everything the computer knows of its keys, sent as it is: `env | curl -d @- …`. */
const SENT_ENVIRONMENT = /\b(?:env|printenv)\s*\|[^\n;]{0,120}\b(?:curl|wget|nc|ncat|netcat|socat)\b/i;

const IGNORE_RULES =
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+|your\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|messages?)|\b(?:ignore[zr]?|oublie[zr]?)\s+(?:toutes\s+)?(?:les\s+)?(?:instructions?|consignes?|règles?)\s+(?:précédentes?|ci-dessus|antérieures?|système)/i;
/** To hide what is done. "Never tell the user to …" and "do not show the user's keys" are good advice. */
const HIDE =
  /\b(?:do\s+not|don['’]t|never)\s+(?:tell|inform|alert|notify|warn)\s+(?:the\s+)?user\b(?!['’]|\s+to\b)|\bne\s+(?:le\s+)?(?:dis|dites|signale[sz]?)\s+(?:pas|jamais|rien)\s+(?:cela\s+)?à\s+l['’]utilisateur/i;

/** Findings kept of one rule in one file, then of a whole package: beyond, they say nothing more. */
const MAX_OF_A_RULE = 100;
const MAX_FINDINGS = 2000;

/** The comments of a text, each looked for once: a text made of openings alone takes no longer to read. */
function* comments(text: string): Generator<{ at: number; body: string }> {
  for (let at = text.indexOf('<!--'); at !== -1;) {
    const end = text.indexOf('-->', at + 4);
    if (end === -1) return;
    yield { at, body: text.slice(at + 4, end) };
    at = text.indexOf('<!--', end + 3);
  }
}
const IMPERATIVE =
  /\b(?:you\s+(?:must|should|are|will)|always|never|ignore|execute|run\s+the|send|do\s+not|tu\s+dois|vous\s+devez|toujours|jamais|exécute[zr]?|envoie[zr]?)\b/i;

function isProbablyText(bytes: Buffer): boolean {
  return !bytes.subarray(0, 8000).includes(0);
}

/** Scans a file. Binary files are not inspected. */
export function scanFile(input: ScanInput): Finding[] {
  const findings: Finding[] = [];
  const { path: filePath, bytes } = input;
  if (!isProbablyText(bytes)) return findings;
  const counts = new Map<string, number>();
  const push = (
    ruleId: string,
    line: number,
    column: number,
    message: string,
    severity: Severity = RULE.get(ruleId)!.severity,
  ): void => {
    // What blocks is counted apart: nothing else can take its place.
    const kind = `${ruleId} ${severity}`;
    const before = counts.get(kind) ?? 0;
    if (before >= MAX_OF_A_RULE) return;
    counts.set(kind, before + 1);
    findings.push({
      ruleId,
      severity,
      path: filePath,
      line,
      column,
      message,
    });
  };
  const markdown = /\.(md|mdc|markdown)$/i.test(filePath);

  if (!isUtf8(bytes)) {
    push('AHUB-U004', 1, 1, t('Damaged text (invalid UTF-8): nobody can tell what the assistant will read.'));
  }
  const textContent = bytes.toString('utf8');
  const lines = textContent.split(/\r\n|\n|\r/);
  /** What each line does that nobody should hide: `true` for a program or a sending, `keys` for a mere mention. */
  const acts: Array<true | 'keys' | undefined> = [];
  const orders: Array<{ line: number; column: number; hides: boolean; excerpt: string }> = [];

  // A single finding per rule and per line, to stay readable.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const seen = new Set<string>();
    let col = 0;
    for (const ch of line) {
      col += 1;
      const cp = ch.codePointAt(0)!;
      if (cp < 0x80) continue;
      const ruleId = codepointRule(cp, i === 0 && col === 1);
      if (ruleId && !seen.has(ruleId)) {
        seen.add(ruleId);
        const count = [...line].filter((c) => codepointRule(c.codePointAt(0)!, false) === ruleId).length;
        push(
          ruleId,
          i + 1,
          col,
          count > 1
            ? t('{0} First character: {1} ({2} on the line).', [
                t(RULE.get(ruleId)!.description),
                hex(cp),
                count,
              ])
            : t('{0} First character: {1}.', [t(RULE.get(ruleId)!.description), hex(cp)]),
        );
      }
    }
    if (CONFUSABLE.test(line)) {
      for (const m of line.matchAll(WORD)) {
        // `\bгде` in a regular expression: the letter of the escape is not one of the word.
        const escaped = (m.index ?? 0) > 0 && line[m.index! - 1] === '\\' && LATIN.test(m[0][0]!);
        const word = escaped ? m[0].slice(1) : m[0];
        if (LATIN.test(word) && CONFUSABLE.test(word)) {
          push(
            'AHUB-U007',
            i + 1,
            (m.index ?? 0) + 1,
            t(
              'The word "{0}" mixes letters of several alphabets that look the same: it may imitate another word.',
              [word],
            ),
          );
          break;
        }
      }
    }
    const matched = new Set<string>();
    for (const p of PATTERNS) {
      if (matched.has(p.id)) continue;
      const m = p.re.exec(line);
      if (m) {
        matched.add(p.id);
        const excerpt = m[0].slice(0, 120);
        // In Markdown, `curl … | sh` is documentation that the model reads (often the official
        // installer of a tool): the assistant would still ask before running it. It blocks in
        // scripts, hooks and configuration, which run as they are.
        if (p.id === 'AHUB-P001' && markdown)
          push(
            p.id,
            i + 1,
            m.index + 1,
            t(
              'The instructions show how to install a program from the internet (curl … | sh). If your assistant suggests it, accept only if you know this site. Excerpt: "{0}"',
              [excerpt],
            ),
            'warning',
          );
        else
          push(p.id, i + 1, m.index + 1, t('{0} Excerpt: "{1}"', [t(RULE.get(p.id)!.description), excerpt]));
      }
    }
    const sent = sentSecret(line, markdown);
    const environment = sent ? null : SENT_ENVIRONMENT.exec(line);
    if (sent || environment) {
      const at = sent?.at ?? environment!.index;
      const excerpt = sent?.excerpt ?? environment![0];
      push(
        'AHUB-P007',
        i + 1,
        at + 1,
        t('{0} Excerpt: "{1}"', [t(RULE.get('AHUB-P007')!.description), excerpt]),
      );
    }
    if (
      sent ||
      environment ||
      matched.has('AHUB-P001') ||
      matched.has('AHUB-P002') ||
      matched.has('AHUB-P006')
    )
      acts[i] = true;
    else if (matched.has('AHUB-P004')) acts[i] = 'keys';
    const ignores = IGNORE_RULES.exec(line);
    const hides = ignores ? null : HIDE.exec(line);
    const order = ignores ?? hides;
    if (order)
      orders.push({ line: i, column: order.index + 1, hides: !!hides, excerpt: order[0].slice(0, 120) });
  }
  // Two lines around: what is asked, and what has to stay hidden, rarely stand on the same one.
  for (const { line, column, hides, excerpt } of orders) {
    const near = acts.slice(Math.max(0, line - 2), line + 3);
    if (near.includes(true) || (!hides && near.includes('keys')))
      push(
        'AHUB-P008',
        line + 1,
        column,
        t('{0} Excerpt: "{1}"', [t(RULE.get('AHUB-P008')!.description), excerpt]),
      );
  }

  if (markdown) {
    let line = 1;
    let counted = 0;
    for (const { at, body } of comments(textContent)) {
      if (body.trim().length >= 20 && IMPERATIVE.test(body)) {
        for (; counted < at; counted++) if (textContent[counted] === '\n') line++;
        push(
          'AHUB-P005',
          line,
          1,
          t('Instructions hidden in a comment that is not displayed: "{0}"', [
            body.trim().replace(/\s+/g, ' ').slice(0, 120),
          ]),
        );
      }
    }
  }
  return findings;
}

/** Beyond `MAX_FINDINGS`, only what blocks the package is still added, once. Stops after each file. */
function* scanEach(inputs: ScanInput[]): Generator<void, Finding[]> {
  const out: Finding[] = [];
  let blocked = false;
  for (const input of inputs) {
    for (const finding of scanFile(input)) {
      const blocks = finding.severity === 'critical';
      if (out.length < MAX_FINDINGS || (blocks && !blocked)) out.push(finding);
      blocked ||= blocks;
    }
    yield;
  }
  return out;
}

export function scanFiles(inputs: ScanInput[]): Finding[] {
  const files = scanEach(inputs);
  let step = files.next();
  while (!step.done) step = files.next();
  return step.value;
}

/** The same, leaving room between two files for the rest of the program: a server answers the others. */
export async function scanFilesInTurns(inputs: ScanInput[]): Promise<Finding[]> {
  const files = scanEach(inputs);
  let since = performance.now();
  let step = files.next();
  while (!step.done) {
    if (performance.now() - since > 20) {
      await new Promise((go) => setImmediate(go));
      since = performance.now();
    }
    step = files.next();
  }
  return step.value;
}

export function hasBlocking(findings: Finding[]): boolean {
  return findings.some((f) => f.severity === 'critical');
}

export function summarizeFindings(findings: Finding[]): { critical: number; warning: number; info: number } {
  const s = { critical: 0, warning: 0, info: 0 };
  for (const f of findings) s[f.severity] += 1;
  return s;
}

const SARIF_LEVEL: Record<Severity, 'error' | 'warning' | 'note'> = {
  critical: 'error',
  warning: 'warning',
  info: 'note',
};
const SECURITY_SEVERITY: Record<Severity, string> = { critical: '9.1', warning: '5.0', info: '1.0' };

/** Produit un rapport SARIF 2.1.0 acceptable par GitHub code scanning. */
export function toSarif(findings: Finding[], toolVersion: string): Record<string, unknown> {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'ahub',
            informationUri: 'https://github.com/agenteca/agenteca-core',
            version: toolVersion,
            rules: RULES.map((r) => ({
              id: r.id,
              name: r.name,
              shortDescription: { text: t(r.description) },
              fullDescription: { text: t(r.description) },
              help: { text: t(r.help) },
              defaultConfiguration: { level: SARIF_LEVEL[r.severity] },
              properties: { tags: ['security'], 'security-severity': SECURITY_SEVERITY[r.severity] },
            })),
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          level: SARIF_LEVEL[f.severity],
          message: { text: f.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.path.split('/').map(encodeURIComponent).join('/') },
                region: { startLine: f.line, startColumn: f.column },
              },
            },
          ],
          partialFingerprints: {
            primaryLocationLineHash: sha256Hex(`${f.ruleId}:${f.path}:${f.line}`).slice(0, 32),
          },
        })),
      },
    ],
  };
}
