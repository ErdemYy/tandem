#!/usr/bin/env node
/**
 * Classifies each incoming request as simple, medium or complex, and says which model
 * the work should run on.
 *
 * Registered as a UserPromptSubmit hook, so it sees every request before Claude answers.
 * It cannot switch this session's model — the app refuses to let a session re-price its
 * own turns — so what it produces is a routing instruction: self-contained work is
 * handed to a subagent pinned to the right model, and everything else stays in the
 * session with a matching effort level.
 *
 * Deterministic and offline on purpose. A classifier that called a model to decide which
 * model to call would cost more than it saves, and could not be tested.
 *
 *   node .claude/hooks/classify-task.mjs             reads a hook payload on stdin
 *   node .claude/hooks/classify-task.mjs --self-test runs the built-in cases
 *   node .claude/hooks/classify-task.mjs --classify "some request"
 */

/** Signals that a request touches design, many modules, or anything load-bearing. */
const COMPLEX = [
  /\brefactor(ing|ed)?\b/i,
  /\bmimari\b|\barchitect(ure|ural)\b/i,
  /\bredesign\b|yeniden tasarla|yeniden yaz|\brewrite\b/i,
  /\bauth(entication|orization)?\b|kimlik doğrulama|yetkilendirme/i,
  /\bşema\b|\bschema\b|\bmigration\b|migrasyon/i,
  /\bcrdt\b|\brga\b|\blamport\b|convergen(ce|t)|yakınsa/i,
  // Domain vocabulary that is load-bearing here and was missing: a request about
  // tombstones or causal stability is never a small change, whatever else it says.
  /tombstone|mezar ?taş|garbage collect|\bgc\b|causal stab|nedensel kararl/i,
  /\bprotocol\b|protokol|wire format/i,
  /race condition|yarış durumu|\bdeadlock\b|concurren(cy|t)/i,
  /\bcluster\b|\bküme\b|anti-?entropy|distributed|dağıtık/i,
  /birçok (modül|dosya)|many (modules|files)|across the (codebase|repo)/i,
  /\bphase \d|\bfaz \d/i,
  /performans(ı)? (iyileştir|optimiz)|optimi[sz]e|\bbenchmark\b/i,
  /\bsecurity\b|güvenlik|vulnerab|zafiyet/i,
  /design (a|the)\b|\btasarla\b/i,
];

/** Signals that a request is a contained change with an obvious shape. */
const SIMPLE = [
  /\btypo\b|yazım hatası|\bimla\b/i,
  // Turkish suffixes swallow the word boundary — "ismini", "hatasını", "rengini" — so
  // these match on the stem rather than the whole word.
  /\brename\b|(isim|ism|adı?n)[iı]?n?[iı]?\s*(değiştir|güncelle)|yeniden adlandır/i,
  /\bcss\b|styling|\bstil\b|ren[kg][iı]?|\bcolor\b|\bpadding\b|\bmargin\b|\bfont\b/i,
  /metni? (değiştir|güncelle)|change the (text|label|wording)|\blabel\b/i,
  /yorum (ekle|satırı)|add a comment/i,
  /\bformat(la)?\b|\bprettier\b|\bindent/i,
  /log (ekle|at)\b|add (a )?log\b|console\.log/i,
  /versiyonu? (yükselt|bump)|bump (the )?version/i,
];

/** Signals of ordinary feature or bug work. */
const MEDIUM = [
  /\bcomponent\b|bileşen/i,
  /\bendpoint\b|\broute\b|\bapi\b/i,
  /test (ekle|yaz)|add (a )?tests?\b|\bcover\b/i,
  /\bquery\b|\bsorgu\b|\bsql\b/i,
  /\bbug\b|\bhata\b|\bfix\b|düzelt/i,
  /\bdebug\b|ayıkla|incele|investigate/i,
  /validat(e|ion)|doğrula/i,
  /\bfeature\b|özellik/i,
];

function countMatches(patterns, text) {
  return patterns.filter((pattern) => pattern.test(text)).length;
}

/**
 * The level, plus the evidence for it.
 *
 * Complex signals win outright: getting an architectural change wrong is expensive in a
 * way that over-spending on a single request is not. Between simple and medium the tie
 * goes to medium, for the same reason.
 */
export function classify(prompt) {
  const text = String(prompt ?? '');
  const complex = countMatches(COMPLEX, text);
  const simple = countMatches(SIMPLE, text);
  const medium = countMatches(MEDIUM, text);

  // A long request, or one naming several files, is not a one-liner whatever it says.
  const files = (text.match(/[\w./-]+\.(ts|tsx|js|mjs|json|md|yml|yaml|sql|css)\b/g) ?? []).length;
  const long = text.length > 600;

  const base = { complex, simple, medium, files, long };

  if (complex > 0 || files >= 4 || (long && medium > 0)) return { level: 'complex', ...base };
  // Structure beats wording: a request naming several files or running long is not
  // simple however it is phrased.
  if (files >= 2 || long) return { level: 'medium', ...base };
  // A simple signal is checked before a medium one because it is the more specific of
  // the two, and the generic one is almost always there as well: "yazım hatasını
  // düzelt" is both a typo fix and, to a keyword, a bug fix.
  if (simple > 0) return { level: 'simple', ...base };
  if (medium > 0) return { level: 'medium', ...base };

  // Nothing matched: questions, follow-ups and short replies land here. Medium is the
  // honest default — assuming "simple" would silently downgrade real work.
  return { level: 'medium', ...base };
}

const PLAN = {
  simple: { label: 'BASİT', agent: 'simple-task', model: 'Haiku 4.5', effort: 'low' },
  medium: { label: 'ORTA', agent: 'medium-task', model: 'Sonnet', effort: 'medium' },
  complex: { label: 'KARMAŞIK', agent: 'complex-task', model: 'Opus', effort: 'high' },
};

export function directive(result) {
  const plan = PLAN[result.level];
  const evidence = `complex=${result.complex} medium=${result.medium} simple=${result.simple} files=${result.files}`;

  if (result.level === 'complex') {
    return (
      `[model routing] Level: ${plan.label} (${evidence}). Keep this in the session, at high effort. ` +
      `Do not hand architectural judgement to a cheaper model.`
    );
  }

  return (
    `[model routing] Level: ${plan.label} (${evidence}). Target: ${plan.model}, ${plan.effort} effort. ` +
    `If the work is self-contained — statable in full in the prompt you write, needing no history from ` +
    `this conversation — delegate it with the Agent tool, subagent_type "${plan.agent}", and report the ` +
    `result. If it depends on context built up here, do it in the session instead and keep the effort ` +
    `proportionate: a subagent starts cold, and re-deriving this repository's context costs more than ` +
    `the cheaper model saves. State which you chose, in one line.`
  );
}

function emit(result) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: directive(result),
      },
    }),
  );
}

const CASES = [
  ['butonun rengini maviye çevir', 'simple'],
  ['README içindeki yazım hatasını düzelt', 'simple'],
  ['şu fonksiyonun ismini değiştir', 'simple'],
  ['bu satıra bir yorum ekle', 'simple'],
  ['yeni bir /docs/:id/export endpointi ekle', 'medium'],
  ['offline store için test ekle', 'medium'],
  ['bu hatayı incele ve düzelt', 'medium'],
  ['versions panelinde yeni bir bileşen istiyorum', 'medium'],
  ['CRDT algoritmasını değiştirelim', 'complex'],
  ['veritabanı şemasını yeniden tasarla', 'complex'],
  ['authentication akışını refactor et', 'complex'],
  ['phase 6 ya geç', 'complex'],
  ['wire protokolünde yarış durumu var, bak', 'complex'],
  ['kümedeki anti-entropy davranışını değiştir', 'complex'],
  ['tombstone GC ye geç', 'complex'],
  ['mezar taşlarını toplayalım', 'complex'],
  ['teşekkürler', 'medium'],
];

function selfTest() {
  let failed = 0;
  for (const [prompt, expected] of CASES) {
    const got = classify(prompt).level;
    const ok = got === expected;
    if (!ok) failed += 1;
    console.log(
      `${ok ? 'ok  ' : 'FAIL'}  want=${expected.padEnd(7)} got=${got.padEnd(7)} ${prompt}`,
    );
  }
  console.log(
    failed === 0 ? `\nall ${CASES.length} cases pass` : `\n${failed} of ${CASES.length} failed`,
  );
  process.exit(failed === 0 ? 0 : 1);
}

if (process.argv.includes('--self-test')) {
  selfTest();
} else if (process.argv.includes('--classify')) {
  emit(classify(process.argv[process.argv.indexOf('--classify') + 1] ?? ''));
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    input += chunk;
  });
  process.stdin.on('end', () => {
    let prompt = '';
    try {
      prompt = JSON.parse(input).prompt ?? '';
    } catch {
      // A payload that cannot be read must never block the request; stay silent.
      process.exit(0);
    }
    emit(classify(prompt));
  });
}
