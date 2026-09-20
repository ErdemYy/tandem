# Tandem — Gerçek Zamanlı Ortak Doküman Editörü (CRDT) Proje Planı

> "Tandem" çalışma adıdır, istediğin zaman değiştir. Bu dosya Claude Code ile projeyi baştan sona geliştirmek için hazırlanmış ana plandır. Kararlar gerekçeleriyle yazıldı; bir karara katılmıyorsan uygulamadan önce ADR (Architecture Decision Record) yazarak değiştir.

---

## 0. Bu dosya nasıl kullanılır

1. Boş bir git reposu aç ve bu dosyayı `docs/PROJECT_PLAN.md` olarak koy.
2. Claude Code'u repo kökünde başlat. İlk oturumu **Plan Mode**'da, Bölüm 14'teki ilk prompt ile aç. Kod yazdırmadan önce Claude'un planı ve sorularını gör.
3. Phase 0'da Bölüm 3'teki kuralları repo köküne `CLAUDE.md` olarak kaydettir. Claude Code her oturumda bu dosyayı otomatik okur; kurallar bu yüzden orada durmalı, sohbette değil.
4. Her phase için temiz bir oturumla başla (`/clear` veya yeni oturum) ve prompt'ta ilgili bölümü göster: `@docs/PROJECT_PLAN.md dosyasındaki Phase 2'yi uygula`.
5. Bir phase, Definition of Done listesinin tamamı yeşil olmadan kapanmaz. Kapanışta commit + git tag (`phase-2-done` gibi) at.
6. Her önemli tasarım kararını `docs/adr/` altına kısa bir ADR olarak yazdır. Bu dosyalar hem Claude Code için hafıza hem de mülakatta anlatacağın hikâye olur.

**Dil kuralı:** Bu plan Türkçe yazıldı ama kod, yorumlar, commit mesajları, README, ADR'ler ve API dokümantasyonu **İngilizce** olmalı. Repo herkese açık bir portföy parçası olacak.

---

## 1. Amaç ve neden bu proje

**Amaç:** Birden fazla kullanıcının aynı metin dokümanını eşzamanlı, çakışmasız ve offline destekli düzenleyebildiği, yatay ölçeklenebilen bir sistem kurmak. Çekirdek sequence CRDT'yi (metin için çakışmasız replike veri yapısı) sıfırdan yazıyoruz.

**Neden iş başvurusu için güçlü:**

- Dağıtık sistem problemi (eşzamanlılık, nedensellik, yakınsama) gerçek bir ürün içinde çözülüyor.
- Full-stack kapsıyor: gerçek zamanlı backend, veritabanı, kimlik doğrulama, frontend, deploy.
- Ölçülebilir: "N eşzamanlı kullanıcıda p95 gecikme", "Yjs'e göre bellek/hız" gibi sayılar CV'ye yazılabilir.
- Canlı demo linki verilebilir; işe alımcı kodu açmasa bile ürünü görür.

**Projenin öne çıkma noktası:** Kendi CRDT'ni yazman, doğruluğunu property-based test ve fuzzing ile kanıtlaman, ve performansını Yjs ile karşılaştırıp dürüstçe raporlaman. Sadece Yjs'i sarmalayan bir editör bu farkı yaratmaz.

---

## 2. Kapsam

### 2.1 MVP (bunlar bitmeden başka özelliğe geçilmez)

- Düz metin / Markdown dokümanlarında çok kullanıcılı eşzamanlı düzenleme, tüm kopyalar yakınsar.
- Canlı imleç ve seçim gösterimi (presence).
- Offline düzenleme; bağlantı gelince otomatik birleştirme.
- Sürüm geçmişi: anlık görüntüler listelenir, bir sürüme geri dönülebilir.
- Kullanıcı hesabı, doküman oluşturma/listeleme, paylaşım (owner / editor / viewer rolleri, paylaşım linki).
- Sunucu tarafı kalıcılık; sunucu yeniden başlasa da veri kaybı yok.
- Birden fazla sunucu örneği arasında senkronizasyon (Redis pub/sub).
- Metrik paneli (Prometheus + Grafana), CI/CD, canlı deploy.

### 2.2 MVP sonrası (isteğe bağlı, sırasıyla)

1. Yorumlar (seçime bağlı, CRDT ID'lerine çapalı).
2. Tombstone çöp toplama (causal stability tabanlı).
3. İkili (binary) kablo formatı.
4. Fugue / YATA karşılaştırması (interleaving azaltma).
5. AI özetleme eklentisi.

### 2.3 Kapsam dışı (bilerek yapılmıyor)

- Zengin metin (bold, tablo vb.). Editör düz metin + Markdown; zengin metin ayrı bir CRDT tasarımı gerektirir ve projeyi dağıtır.
- Mobil uygulama.
- Çoklu tab arası BroadcastChannel senkronizasyonu (her sekme ayrı replika).
- Uçtan uca şifreleme.

---

## 3. Claude Code çalışma kuralları (`CLAUDE.md` içeriği)

> Phase 0'da aşağıdaki bloğu repo köküne `CLAUDE.md` olarak kaydet. Komut isimleri Phase 0'da kurulacak scriptlerle birebir aynı olmalı.

```markdown
# Tandem — Claude Code rules

## Project
Real-time collaborative text editor built on a custom sequence CRDT (RGA-based).
Monorepo: pnpm workspaces. TypeScript everywhere (strict). Full plan: docs/PROJECT_PLAN.md.

## Commands
- pnpm install            install deps
- pnpm dev                run server + web in watch mode
- pnpm test               unit + property tests (vitest)
- pnpm test:e2e           Playwright end-to-end tests
- pnpm lint / pnpm typecheck / pnpm format
- pnpm bench              CRDT benchmarks (bench/)
- docker compose up       full stack (server x3, postgres, redis, caddy, prometheus, grafana)

## Rules
- Language: code, comments, commits, docs are English.
- Work phase by phase from docs/PROJECT_PLAN.md. Do not start the next phase before the current Definition of Done is green.
- CRDT package (packages/crdt) is test-first: write the failing property/unit test, then the implementation.
- packages/crdt must have zero runtime dependencies and no Node/DOM-specific APIs (runs in browser and Node).
- Never add a dependency without stating why in the PR/commit message. Prefer the standard library.
- Every WebSocket message and REST body is validated with zod at the boundary.
- No secrets in the repo. Config via environment variables, documented in .env.example.
- Commits: Conventional Commits (feat:, fix:, test:, docs:, perf:, refactor:, chore:). Small, focused commits; tests green before each commit.
- Significant design decisions get an ADR in docs/adr/NNNN-title.md (context, decision, consequences).
- Do not weaken or delete a failing test to make CI pass. If a test is wrong, explain why first.
- Performance claims must be backed by a reproducible benchmark in bench/.
- Ask before: changing the CRDT algorithm, the wire protocol, or the DB schema after Phase 3.

## Quality gates (CI must pass)
- typecheck, lint, format check
- unit + property tests; packages/crdt coverage >= 90% lines
- build of all packages and Docker images
```

---

## 4. Teknoloji kararları ve gerekçeleri

| Alan | Karar | Gerekçe |
|---|---|---|
| Dil | TypeScript (strict), tüm katmanlarda | CRDT kütüphanesi hem tarayıcıda hem sunucuda **aynı kodla** çalışmalı. Go seçilirse CRDT iki kez yazılır ve ikisinin uyumu ayrı bir risk olur. |
| Monorepo | pnpm workspaces | Paketler arası paylaşım (crdt, protocol) basit ve hızlı. |
| Sunucu | Node.js + Fastify + `ws` | Hafif, hızlı, WebSocket üzerinde tam kontrol. |
| Frontend | React + Vite + CodeMirror 6 | CM6, düz metin/Markdown için ideal; transaction modeli CRDT operasyonlarına temiz eşlenir. |
| Veritabanı | PostgreSQL 16 + Drizzle ORM | İlişkisel veri + append-only işlem günlüğü. Drizzle tip güvenli ve hafif. |
| Ara katman | Redis (ioredis) | Sunucu örnekleri arası pub/sub ve presence. |
| Doğrulama | zod | Sınırda çalışma zamanı doğrulaması; tipler şemadan türetilir. |
| Test | Vitest, fast-check, Playwright, k6 | Birim + property-based + e2e + yük testi. |
| Kimlik | argon2id + httpOnly cookie oturumu | Basit, güvenli, JWT karmaşıklığı yok. |
| Log / metrik | pino, prom-client, Prometheus, Grafana | Standart gözlemlenebilirlik yığını. |
| Altyapı | Docker, docker-compose, Caddy, GitHub Actions | Tek komutla tüm yığın; Caddy WebSocket ve otomatik TLS için kolay. |
| Deploy | Bir VPS (Hetzner vb.) + docker-compose **veya** Fly.io | Çoklu sunucu örneğini göstermek için VPS'te compose en şeffafı. Kubernetes opsiyonel ve MVP dışı. |

**Not:** Go'ya ilgin varsa, sunucuyu Go'da yeniden yazmak MVP sonrası bir "v2" hikâyesi olabilir; ilk sürümde tek dil, tek CRDT.

---

## 5. Repo yapısı

```
tandem/
├─ apps/
│  ├─ server/            Fastify + WebSocket sunucusu
│  │  └─ src/{http,ws,docs,auth,db,metrics,config}/
│  └─ web/               React + Vite + CodeMirror istemcisi
│     └─ src/{editor,sync,offline,auth,pages,ui}/
├─ packages/
│  ├─ crdt/              Sequence CRDT kütüphanesi (bağımlılıksız)
│  ├─ protocol/          Paylaşılan mesaj tipleri + zod şemaları
│  └─ sim/               Deterministik ağ simülatörü + fuzz altyapısı
├─ bench/                CRDT benchmark'ları (Yjs karşılaştırması dahil)
├─ deploy/
│  ├─ docker/            Dockerfile'lar
│  ├─ compose.yml        server x3, postgres, redis, caddy, prometheus, grafana
│  ├─ caddy/  prometheus/  grafana/
│  └─ k6/                Yük testi senaryoları
├─ docs/
│  ├─ PROJECT_PLAN.md    (bu dosya)
│  ├─ adr/               Architecture Decision Records
│  ├─ ARCHITECTURE.md
│  └─ BENCHMARKS.md
├─ .github/workflows/    ci.yml, deploy.yml
├─ CLAUDE.md
└─ README.md
```

---

## 6. CRDT tasarımı (`packages/crdt`)

Bu bölüm projenin kalbidir. Buradaki tasarım **başlangıç noktasıdır**: Phase 1'in ilk işi bunu ADR-001 olarak doğrulamak veya gerekçeyle değiştirmektir.

### 6.1 Model

- **Algoritma:** RGA (Replicated Growable Array) tabanlı sequence CRDT. Her karakter benzersiz bir kimlik taşır ve eklendiği anda solundaki karakteri (`origin`) hatırlar.
- **Silme:** Karakterler fiziksel olarak silinmez, "tombstone" (mezar taşı) olarak işaretlenir. Bu, eşzamanlı işlemlerin doğru sıralanabilmesi için gereklidir.
- **Kimlik:** `OpId = { client, seq }`. `seq`, her istemci için 0'dan başlayan, boşluksuz artan sayaçtır. Yalnızca **insert**'ler seq tüketir.
- **Sıralama:** Her insert bir Lamport zamanı (`lamport`) taşır. Aynı `origin`'e eşzamanlı eklenen karakterler `(lamport, client)` çiftine göre azalan sırada dizilir (büyük olan solda).
- **Birim:** Bir öğe = bir UTF-16 kod birimi. Gerekçe: CodeMirror ve JavaScript string'leri UTF-16 kullanır; dönüşüm hatası riskini ortadan kaldırır. Vekil çiftler (emoji) tek insert operasyonunda gelir ve editörde ortadan bölünemez. Bu karar ADR-002'ye yazılacak.
- **Silmeler seq tüketmez.** Silme, hedef ID aralıklarını tombstone yapan idempotent ve değişmeli bir işlemdir (Yjs'teki DeleteSet mantığı). Bu sayede sürüm vektörü yalnızca insert'leri izler ve durum tabanlı senkronizasyon temiz kalır.

### 6.2 Veri tipleri (taslak)

```ts
type ClientId = string;                       // nanoid(10), replika başına benzersiz
interface OpId { client: ClientId; seq: number }

// Run-length gösterim: value.length = n ise n karakter eklenir.
// Karakter k: id = {client, seq + k}, lamport = lamport + k,
// origin = (k == 0 ? op.origin : önceki karakterin id'si)
interface InsertOp {
  id: OpId;
  lamport: number;
  origin: OpId | null;                        // null = dokümanın başı
  value: string;
}
interface DeleteRange { client: ClientId; seq: number; len: number }

interface Update {
  inserts: InsertOp[];
  deletes: DeleteRange[];
}

type VersionVector = Record<ClientId, number>;  // client -> sıradaki beklenen seq
```

### 6.3 Genel API (taslak)

```ts
class Doc {
  constructor(clientId: ClientId);

  // Yerel düzenleme: durumu günceller, yayınlanacak Update'i döner
  insert(index: number, text: string): Update;
  delete(index: number, length: number): Update;

  // Uzak güncelleme: idempotent, nedensel sırayı kendisi sağlar (bekleyen tampon)
  applyUpdate(update: Update): Patch[];       // editörün uygulayacağı indeks tabanlı yamalar

  toString(): string;
  readonly length: number;

  versionVector(): VersionVector;
  updateSince(sv: VersionVector): Update;     // sv'nin eksiği + tam delete set
  encodeState(): Uint8Array;                  // snapshot (v0: JSON, sonra binary)
  static decodeState(bytes: Uint8Array, clientId: ClientId): Doc;

  // İmleç çapalama (indeks yerine kimlik)
  idAt(index: number): OpId | null;
  indexOf(id: OpId | null, assoc: -1 | 1): number;
}

type Patch =
  | { type: 'insert'; index: number; text: string }
  | { type: 'delete'; index: number; length: number };
```

### 6.4 Entegrasyon kuralları

**Insert (uzak):** `origin`'in konumunu bul. Sonraki öğe yeni öğeden `(lamport, client)` bakımından **büyük** olduğu sürece ilerle (bu, büyük kardeşin ve onun tüm alt ağacının atlanmasını sağlar). İlk küçük öğenin önüne ekle. Bu kuralın doğruluğu şu invariant'a dayanır: her öğenin `lamport`'u kendi `origin`'inin `lamport`'undan büyüktür. Yerel ekleme yapılırken `lamport = max(görülen tüm lamport'lar) + 1` olmalı ve uzak operasyon alındığında yerel saat güncellenmelidir.

**Nedensel teslim:** Bir insert, (a) aynı istemcinin önceki `seq`'leri ve (b) `origin` öğesi entegre olmadan uygulanamaz. Uygunsuz olanlar `pending` tamponuna girer ve bağımlılık gelince yeniden denenir. Tekrar gelen (`seq < sv[client]`) insert'ler yok sayılır (idempotent). Delete'in hedefleri henüz yoksa, o aralık da bekletilir.

**Delete:** Hedef öğeleri tombstone yap. Zaten tombstone ise etkisizdir.

**Yerel insert:** `origin` = eklenen konumun solundaki **görünür** öğenin kimliği (tombstone'lar indekse sayılmaz). İndeks → öğe çevirisi hızlı olmalıdır (Bölüm 6.6).

### 6.5 Doğruluk stratejisi (en önemli kısım)

CRDT'de "çalışıyor gibi" yetmez. Şunlar zorunlu:

1. **Yakınsama (convergence) property testi:** N replika (2–5), rastgele yerel düzenlemeler, operasyonlar her replikaya rastgele sırada ve tekrarlarla teslim edilir. Sonuçta tüm replikaların `toString()` çıktısı aynı olmalı. (`fast-check` ile, binlerce koşu.)
2. **Nedensellik ihlali testi:** Operasyonları nedensel sırayı bozarak teslim et; `pending` tamponu sonunda hepsini doğru uygulamalı.
3. **İdempotans:** Aynı update'i iki kez uygulamak durumu değiştirmemeli.
4. **Tek kullanıcı doğruluğu:** Rastgele insert/delete dizisi, aynı işlemleri düz bir `string` üzerinde uygulayan bir "oracle" ile karşılaştırılır.
5. **Diferansiyel test:** Optimize edilmiş sürüm (v1/v2), basit ve yavaş v0 referans implementasyonuyla aynı rastgele işlem dizilerinde karşılaştırılır. **v0 referans olarak repoda kalır** (`packages/crdt/src/reference/`).
6. **Ağ simülatörü (`packages/sim`):** Tohum (seed) ile deterministik; mesaj gecikmesi, sıra bozulması, kayıp+yeniden gönderim, replika kopması/geri gelmesi simüle eder. Bir hata bulunduğunda seed ile birebir tekrar üretilebilir olmalı ve o seed regresyon testine eklenmeli.
7. **Bilinen anomaliler:** Eşzamanlı ardışık yazımlarda metin serpiştirmesi (interleaving) davranışını ölçen test yaz ve sonucu ADR'ye kaydet. Sorun belirginse Fugue değerlendirilir (MVP sonrası madde).

### 6.6 Performans planı (üç aşama)

| Sürüm | Yapı | Amaç |
|---|---|---|
| **v0** | Düz dizi, öğe başına 1 karakter, doğrusal aramalar | Doğruluk ve referans (oracle). Hız önemsiz. |
| **v1** | Run-length bloklar (ardışık yazılan karakterler tek öğe), `id → blok` haritası | Bellek ve hız için büyük kazanç; gerçek düzenleme izlerinde 10x+ beklenir. |
| **v2** | Sıra istatistikli ağaç (order-statistic tree / B-tree / parçalı liste) ile O(log n) indeks↔öğe çevirisi | 100K+ karakterlik dokümanlarda tıkanmayı önler. |

Her geçişte önce benchmark ölç, sonra optimize et; ölçüm sonuçları `docs/BENCHMARKS.md`'ye girer. Optimizasyon ancak v0 ile diferansiyel testler yeşilken kabul edilir.

### 6.7 Tombstone büyümesi

Silmeler belleği küçültmez. MVP'de: tombstone oranını (`tombstones / toplam öğe`) ölç, metrik olarak dışa aktar ve `docs/adr/`'ye etkisini yaz. Çöp toplama (tüm replikaların silmeyi gördüğünün bilindiği "causal stability" noktasından sonra) MVP sonrası bir madde; sunucu, bağlı ve bilinen tüm replikaların sürüm vektörlerinin minimumunu tutarak bunu yapabilir ama çevrimdışı replikalar bunu zorlaştırır. Bu yüzden ilk sürümde yapılmaz.

---

## 7. İletişim protokolü (`packages/protocol`)

- Taşıma: WebSocket, ilk sürümde **JSON** (hata ayıklaması kolay). İkili biçim, benchmark'ta kazanç gösterirse MVP sonrası eklenir.
- Her mesaj `zod` şemasıyla doğrulanır; tipler şemadan türetilir. İstemci ve sunucu **aynı şemaları** kullanır.
- Maksimum mesaj boyutu ve mesaj başına operasyon sayısı sınırlıdır (Bölüm 11).

```ts
// İstemci → Sunucu
{ t: 'join', docId: string, clientId: ClientId, sv: VersionVector }
{ t: 'update', mid: number, update: Update }           // mid: istemcinin artan mesaj numarası
{ t: 'awareness', state: AwarenessState | null }
{ t: 'ping' }

// Sunucu → İstemci
{ t: 'sync', role: 'owner'|'editor'|'viewer', update: Update, sv: VersionVector }
{ t: 'update', update: Update }
{ t: 'ack', mid: number }                              // DB'ye yazıldıktan sonra
{ t: 'awareness', peers: Record<ClientId, AwarenessState> }
{ t: 'error', code: string, message: string }
{ t: 'pong' }

interface AwarenessState {
  user: { name: string; color: string };
  cursor: { anchor: OpRef; head: OpRef } | null;       // indeks değil, CRDT kimliğine çapalı
}
interface OpRef { id: OpId | null; assoc: -1 | 1 }
```

**Bağlanma el sıkışması:**

1. İstemci `join` gönderir (kendi `sv`'siyle).
2. Sunucu yetkiyi doğrular, dokümanı belleğe alır (gerekirse), `sync` döner: istemcinin eksiği olan insert'ler + **tam delete set** + sunucunun `sv`'si.
3. İstemci `sync`'i uygular, ardından sunucunun eksiği olanı (`doc.updateSince(serverSv)`) `update` olarak yollar. Bekleyen (ack'lenmemiş) tüm mesajlar bu yolla kendiliğinden yeniden gönderilmiş olur.
4. Normal akış: yerel düzenlemeler `update` ile gider, sunucu DB'ye yazınca `ack` döner, diğer istemcilere `update` yayınlanır.

Bu yapı yeniden bağlanmayı ve offline birleştirmeyi **aynı kod yolundan** geçirir; ayrı bir "offline modu" yoktur.

---

## 8. Sunucu ve yatay ölçekleme (`apps/server`)

### 8.1 Bileşenler

- **HTTP (Fastify):** kimlik doğrulama, doküman CRUD, üyelik/paylaşım, sürümler, `/healthz`, `/metrics`.
- **WebSocket gateway:** bağlantı yönetimi, mesaj doğrulama, oda (`DocRoom`) yönetimi.
- **DocRoom:** bellekte bir `crdt.Doc`, bağlı istemciler, son aktivite zamanı. Doküman ilk bağlantıda **son snapshot + snapshot sonrası işlem kuyruğu** ile yüklenir; son bağlantı ayrıldıktan N dakika sonra bellekten atılır.

### 8.2 Yazma yolu (sıra önemli)

1. İstemciden `update` gelir → zod doğrulaması → rol (viewer ise reddet) → hız sınırı → boyut sınırları.
2. `doc.applyUpdate` ile belleğe entegre et. Nedensel olarak hazır olmayanlar `pending`'de bekler ve **kalıcı hale getirilmez**.
3. Entegre olan (etkisi olan) operasyonlar kısa bir tampon (≤ 20 ms veya ≤ 100 operasyon) ile toplanıp tek bir SQL işlemiyle `doc_ops`'a yazılır. Insert'ler `ON CONFLICT DO NOTHING` ile idempotenttir; **etkisiz** silmeler (hedefler zaten tombstone) yazılmaz ve yayınlanmaz.
4. **Commit sonrası:** gönderene `ack`, aynı örnekteki diğer istemcilere `update`, Redis'e `doc:{id}:ops` kanalına yayın.
5. Diğer sunucu örnekleri Redis'ten gelen update'i **yalnızca belleğe** uygular (DB'ye yazmaz), kendi istemcilerine iletir. Kendi yayınlarını `instanceId` ile ayıklar.

**Ack zamanlaması:** Bir `update` mesajının `ack`'i, içindeki tüm operasyonlar kalıcı hale geldikten sonra gönderilir. Bağımlılığı bekleyen (`pending`) operasyon varsa ack de bekler; bu bekleme normalde kısadır, çünkü bağımlılık zaten başka bir örnek tarafından commit edilmiştir ve Redis veya anti-entropy ile gelir. 30 sn içinde çözülmezse sunucu `error` gönderip bağlantıyı kapatır (istemci yeniden bağlanıp el sıkışmayla durumu onarır).

**Değişmez (invariant):** DB'deki `global_seq` sırası her zaman nedensel olarak geçerli bir sıradır. Çünkü (a) yalnızca entegre olabilmiş operasyonlar yazılır, (b) yayın commit'ten sonra yapılır. Bu sayede DB'den yeniden oynatma (replay) sırasında tampon gerekmez. Bu invariant'ı bir testle doğrula.

### 8.3 Anti-entropy (Redis mesaj kaybına karşı)

Redis pub/sub "at-most-once"tır; bir mesaj kaybolursa örneğin bellekteki kopyası geride kalır. Çözüm: her oda bildiği son `global_seq`'i tutar; (a) Redis bağlantısı yeniden kurulunca, (b) her 5 saniyede bir sessiz kalan odalar için, `SELECT ... WHERE document_id = $1 AND global_seq > $2 ORDER BY global_seq` ile eksikleri Postgres'ten çeker ve uygular. Bunu bir kaos testiyle doğrula: yük altında Redis'i durdur/başlat, sonunda tüm örneklerin ve istemcilerin yakınsadığını göster.

### 8.4 Snapshot (kompaksiyon)

Her 5.000 operasyonda veya doküman boşa çıkınca, o an odayı tutan örnek `pg_try_advisory_lock(hashtext(document_id::text))` alarak `encodeState()` çıktısını `doc_snapshots`'a yazar (aynı anda tek örnek yazsın). Yükleme = en son snapshot + `global_seq > snapshot.up_to_global` olan işlemler. Eski `doc_ops` satırları, en az bir snapshot kapsıyorsa arşivlenebilir/silinebilir (MVP'de silinmez; ADR'de not düş).

### 8.5 Yük dengeleme ve arıza

- Caddy, WebSocket'leri 3 sunucu örneğine dağıtır; yapışkan oturum (sticky session) gerekmez.
- Bir örnek düşerse istemciler **üstel geri çekilme + jitter** ile yeniden bağlanır; el sıkışması tüm durumu onarır.
- Zarif kapanış: `SIGTERM`'de yeni bağlantı kabul etme, bekleyen yazımları boşalt, istemcilere kapanış kodu gönder.

### 8.6 Doküman ve üyelik API'si (REST, taslak)

```
POST   /auth/register            POST /auth/login          POST /auth/logout
GET    /me
POST   /docs                     GET  /docs                GET  /docs/:id
PATCH  /docs/:id (title)         DELETE /docs/:id
PUT    /docs/:id/members/:userId (role)    DELETE /docs/:id/members/:userId
POST   /docs/:id/share-links (role, expiresAt)   POST /share/:token/accept
GET    /docs/:id/versions        POST /docs/:id/versions (label)   GET /docs/:id/versions/:vid
POST   /ws-ticket (docId)        // kısa ömürlü, tek kullanımlık WebSocket bileti
GET    /healthz    GET /metrics
```

---

## 9. Veritabanı şeması (PostgreSQL)

```sql
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext UNIQUE NOT NULL,
  password_hash text NOT NULL,                    -- argon2id
  display_name  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES users(id),
  title      text NOT NULL DEFAULT 'Untitled',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE document_members (
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner','editor','viewer')),
  PRIMARY KEY (document_id, user_id)
);

CREATE TABLE share_links (
  token       text PRIMARY KEY,                   -- yüksek entropili rastgele
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('editor','viewer')),
  expires_at  timestamptz,
  created_by  uuid NOT NULL REFERENCES users(id)
);

-- Bir clientId'nin hangi kullanıcıya ait olduğunu sabitler (kimliğe bürünmeyi engeller)
CREATE TABLE doc_replicas (
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  client_id   text NOT NULL,
  user_id     uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (document_id, client_id)
);

-- Nedensel sıraya uygun, ekleme-yalnızca işlem günlüğü
CREATE TABLE doc_ops (
  document_id uuid   NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  global_seq  bigserial,
  kind        text   NOT NULL CHECK (kind IN ('ins','del')),
  client_id   text   NOT NULL,
  client_seq  integer,                            -- insert için seq; delete için NULL
  payload     jsonb  NOT NULL,                    -- InsertOp veya DeleteRange[]
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX doc_ops_ins_uniq ON doc_ops (document_id, client_id, client_seq) WHERE kind = 'ins';
CREATE INDEX doc_ops_replay ON doc_ops (document_id, global_seq);

-- Kompaksiyon snapshot'ları (yükleme hızı için)
CREATE TABLE doc_snapshots (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id   uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  up_to_global  bigint NOT NULL,
  state         bytea  NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX doc_snapshots_latest ON doc_snapshots (document_id, up_to_global DESC);

-- Kullanıcıya görünen sürüm geçmişi
CREATE TABLE doc_versions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id    uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_vector jsonb NOT NULL,
  text           text  NOT NULL,                  -- o andaki düz metin
  label          text,
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
```

**Sürüme geri dönüş:** İstemci sürümün `text`'ini alır, mevcut metinle ortak önek/sonek (veya Myers) farkını hesaplar ve sonucu **normal yerel düzenleme** olarak uygular. Böylece geri dönüş de bir CRDT operasyonudur, geçmiş silinmez, herkes yakınsar. Otomatik sürümler: aktif düzenleme sırasında en fazla 10 dakikada bir; kullanıcı ayrıca etiketli sürüm alabilir.

Migrasyonlar `drizzle-kit` ile üretilir ve repoya girer.

---

## 10. İstemci (`apps/web`)

### 10.1 Katmanlar

- **`sync/`**: WebSocket bağlantısı, yeniden bağlanma (üstel geri çekilme + jitter), el sıkışması, `mid`/`ack` ve gönderilmemiş mesaj kuyruğu (outbox). UI'dan bağımsız, test edilebilir bir sınıf.
- **`editor/`**: CodeMirror 6 ↔ `crdt.Doc` bağlayıcısı.
- **`offline/`**: IndexedDB kalıcılığı.
- **`auth/`, `pages/`, `ui/`**: giriş, doküman listesi, editör sayfası, paylaşım diyaloğu, sürüm paneli.

### 10.2 CodeMirror bağlayıcısı

- **Yerel → CRDT:** `EditorView.updateListener` içinde `update.changes.iterChanges((fromA, toA, fromB, toB, inserted) => ...)`. Aynı transaction'daki birden fazla değişiklikte, önceki değişikliklerin yarattığı kaymayı (`offset += inserted.length - (toA - fromA)`) hesaba katarak önce `delete`, sonra `insert` uygula. Üretilen `Update`'ler outbox'a ve WebSocket'e gider.
- **CRDT → Editör:** `applyUpdate` bir `Patch[]` döner; bunlar tek bir transaction'da `view.dispatch` edilir ve transaction `remoteAnnotation` ile işaretlenir. `updateListener` bu işaretli transaction'ları yok sayar (yankıyı önler).
- **Undo/redo:** CM6 `history()` kullanılır; uzak transaction'lar `Transaction.addToHistory.of(false)` ile işaretlenir. Kullanıcı kendi değişikliklerini geri alır, başkalarınınkini değil. Bunun için bir e2e test yaz (A yazar, B yazar, A undo → yalnızca A'nınki gider).
- **Tuzaklar:** IME/kompozisyon girişi, yapıştırma, çok imleçli seçim ve çok satırlı değişiklikler için test ekle.

### 10.3 Presence (imleçler)

- İmleç ve seçim, indeks yerine `OpRef` (CRDT kimliği + `assoc`) olarak yayınlanır; alıcı `doc.indexOf(...)` ile kendi indeksine çevirir. Böylece uzak düzenlemeler imleci kaydırmaz.
- Presence **kalıcı değildir**; Redis pub/sub + bellekte TTL (30 sn, 10 sn'de bir heartbeat). Yayın hızı sınırlı (≈ 10/sn).
- CM6 `Decoration` ile renkli imleç ve isim etiketi çizilir.

### 10.4 Offline

- Her replika için IndexedDB'de şu tutulur: `encodeState()` çıktısı, ack'lenmemiş outbox. Yazma debounce'lu (≈ 100 ms) ve `visibilitychange`/`pagehide`'da zorla boşaltılır.
- `clientId`, sekme başına `sessionStorage`'da saklanır (yenilemede korunur, sekmeler arası çakışmaz). Aynı `clientId` ile iki sekmenin aynı `seq`'leri üretmesi **veri bozar**; bu yüzden ID sekmeler arasında asla paylaşılmaz. (MVP sonrası: Web Locks API ile sahipsiz replika kurtarma.)
- Bağlantı kopunca editör çalışmaya devam eder, durum çubuğunda "Offline" görünür; bağlanınca Bölüm 7'deki el sıkışması her şeyi birleştirir.

---

## 11. Güvenlik

- **Parola:** argon2id. **Oturum:** httpOnly + Secure + SameSite=Lax cookie, sunucu tarafı oturum kaydı. CSRF için durum değiştiren isteklerde `Origin` doğrulaması ve/veya çift gönderim token'ı.
- **WebSocket kimliği:** Tarayıcı WS'lerde özel header gönderemez; bu yüzden `POST /ws-ticket` ile 30 sn ömürlü, tek kullanımlık bilet alınır ve WS URL'sinde/ilk mesajda sunulur. `join` sırasında **doküman üyeliği ve rol** her seferinde doğrulanır.
- **`clientId` sahipliği:** `join`'de `doc_replicas` kontrol edilir; başka kullanıcıya ait `clientId` reddedilir. Bağlantı yalnızca kendi `clientId`'sinin `id.client` alanını taşıyan insert'leri kabul eder.
- **Rol zorlaması:** viewer'ın `update`'leri reddedilir (sadece client-side gizleme yetmez).
- **Kötüye kullanıma karşı sınırlar:** mesaj başına maksimum bayt ve operasyon sayısı, tek insert'te maksimum karakter, doküman başına maksimum toplam boyut, `pending` tamponu için tavan (aşınca bağlantıyı kes), bağlantı başına token-bucket hız sınırı, IP başına giriş denemesi sınırı.
- **Girdi doğrulama:** her sınırda zod. **HTTP başlıkları:** `@fastify/helmet`, sıkı CORS. **Gizli bilgiler:** yalnızca ortam değişkeni; `.env.example` repoda, gerçek `.env` asla.
- **Bağımlılık taraması:** CI'da `pnpm audit` ve Dependabot.

---

## 12. Gözlemlenebilirlik ve ölçüm planı

### 12.1 Metrikler (Prometheus)

`tandem_ws_connections`, `tandem_docs_in_memory`, `tandem_ops_received_total{kind}`, `tandem_ops_persisted_total`, `tandem_apply_update_seconds` (histogram), `tandem_pg_write_seconds` (histogram), `tandem_redis_publish_lag_seconds`, `tandem_pending_ops` (nedensel tampon boyutu), `tandem_tombstone_ratio`, `tandem_ack_latency_seconds`, `tandem_antientropy_repairs_total`. Loglar `pino` ile yapılandırılmış JSON, her satırda `docId`, `clientId`, `requestId`.

Grafana panosu (repoda JSON olarak): bağlantı sayısı, operasyon/sn, p50/p95/p99 gecikmeler, bellekteki doküman sayısı, tombstone oranı, anti-entropy onarımları.

### 12.2 CRDT benchmark'ları (`bench/`)

- **Veri:** gerçek düzenleme izleri (örn. `josephg/editing-traces` deposundaki `automerge-paper`, `rustcode`, `sveltecomponent`, `seph-blog1`) ve `dmonad/crdt-benchmarks`'taki B1–B4 senaryolarının mantığı. Bunların güncel erişilebilirliğini ve formatını Phase 6'da doğrula; erişilemezse aynı tipte sentetik iz üret ve bunu BENCHMARKS.md'de belirt.
- **Karşılaştırılanlar:** Tandem v0, v1, v2; Yjs; isteğe bağlı Automerge/Loro.
- **Ölçütler:** izi uygulama süresi, tepe bellek, kodlanmış durum boyutu, uzak update uygulama süresi, 1.000 ve 10.000 eşzamanlı operasyonla birleştirme süresi.
- **Rapor:** tablo + grafik + yorum. **Dürüst ol:** Yjs'ten yavaşsan bunu yaz, nedenini ve öğrendiklerini açıkla. Şeffaf bir rapor abartılı bir iddiadan daha çok itibar kazandırır. Hedefi ilk ölçümden sonra ADR'ye yaz (örn. "Yjs'in 10 katı içinde"); önceden uydurma hedef koyma.

### 12.3 Uçtan uca yük testi (k6, `deploy/k6/`)

Senaryolar: (1) tek dokümanda 1 / 10 / 50 / 100 / 250 eşzamanlı yazar; (2) 500 doküman × 2 kullanıcı; (3) yükte bir sunucu örneğini öldürme (yeniden bağlanma fırtınası); (4) yükte Redis'i durdur/başlat (anti-entropy). Ölçüt: yazarın operasyonunun başka bir istemcide görünmesine kadar geçen süre (uçtan uca yayılma gecikmesi) p50/p95/p99, hata oranı, sunucu CPU/bellek. Her sonuç sonunda **tüm istemcilerin ve sunucuların aynı metne yakınsadığı** doğrulanır; bu, gecikmeden daha önemli bir başarı ölçütüdür.

---

## 13. Phase planı

Süre tahmini ≈ 16 hafta (ders yükün yoğunsa her phase'i bir hafta uzat). Her phase bağımsız bir oturumda yürütülebilecek boyuttadır. **Definition of Done (DoD) maddelerinin hepsi yeşil olmadan sonraki phase'e geçme.**

| Phase | Konu | Hafta |
|---|---|---|
| 0 | Repo iskeleti, CI, geliştirme ortamı | 1 |
| 1 | CRDT çekirdeği (v0) + test/simülatör altyapısı | 2–5 |
| 2 | Protokol, minimal sunucu, editör ve ilk canlı senkronizasyon | 6–7 |
| 3 | Kimlik, dokümanlar, yetkilendirme, Postgres kalıcılığı | 8–9 |
| 4 | Offline, presence, sürüm geçmişi, undo | 10–11 |
| 5 | Yatay ölçekleme, gözlemlenebilirlik, deploy | 12–13 |
| 6 | Performans (v1/v2), benchmark, yük testi | 14 |
| 7 | Sertleştirme, dokümantasyon, demo, blog | 15–16 |

### Phase 0 — İskelet

**Görevler**
- [ ] pnpm workspace: `apps/server`, `apps/web`, `packages/{crdt,protocol,sim}`, `bench`.
- [ ] `tsconfig.base.json` (strict, `noUncheckedIndexedAccess`), ESLint + Prettier, Vitest.
- [ ] Kök scriptler: `dev`, `test`, `test:e2e`, `lint`, `typecheck`, `format`, `bench`, `build` (Bölüm 3'teki isimlerle birebir).
- [ ] `docker compose` ile geliştirme için Postgres 16 + Redis 7.
- [ ] GitHub Actions `ci.yml`: install (cache), typecheck, lint, test, build.
- [ ] `CLAUDE.md` (Bölüm 3), `README.md` iskeleti (İngilizce), `.env.example`, `docs/adr/0000-template.md`, ADR-0001 "Monorepo & TypeScript everywhere".

**DoD**
- `pnpm install && pnpm lint && pnpm typecheck && pnpm test` yerelde ve CI'da yeşil (henüz boş/örnek testlerle).
- `docker compose up -d postgres redis` çalışıyor; README'de tek komutla kurulum anlatılıyor.

### Phase 1 — CRDT çekirdeği

**Görevler**
- [ ] **ADR-0002 (algoritma):** RGA, YATA (Yjs) ve Fugue'u kısaca karşılaştır; RGA ile başlama gerekçesini yaz, Bölüm 6'daki tasarımı doğrula. Bu ADR'yi **sen oku ve anladığından emin ol**.
- [ ] Tipler (`OpId`, `InsertOp`, `DeleteRange`, `Update`, `VersionVector`) ve `Doc` v0 (Bölüm 6.2–6.4), `src/reference/` altında.
- [ ] Yerel `insert`/`delete`, uzak `applyUpdate` (+ `Patch` üretimi), `pending` tamponu, `versionVector`, `updateSince`, `idAt`/`indexOf`.
- [ ] `encodeState`/`decodeState` (v0: JSON; çıktının başında **format sürüm numarası** olsun ki sonra binary'ye geçilebilsin).
- [ ] Bölüm 6.5'teki 1–5 numaralı testler (yakınsama, nedensellik, idempotans, tek kullanıcı oracle'ı, diferansiyel test için altyapı).
- [ ] `packages/sim`: seed'li deterministik ağ simülatörü (gecikme, sıra bozma, kayıp+yeniden gönderme, replika kopma/dönme) + fuzz runner. Bulunan hatalı seed'ler `regressions/` altında test olarak saklanır.
- [ ] Paket README'si: API, invariant'lar, örnek kullanım.

**DoD**
- Yakınsama property testi ≥ 10.000 koşu yeşil (CI'da hızlı profil ~1.000, gece/manuel profil 100.000).
- `packages/crdt` satır kapsamı ≥ %90; sıfır runtime bağımlılığı.
- Simülatörde 5 replika, %20 mesaj kaybı, sıra bozma ve rastgele kopmalarla 1.000 seed yakınsıyor.
- Interleaving davranışı testi yazıldı, sonucu ADR'ye not düşüldü.

> **Önemli:** Bu phase'i Claude Code ile yazarken bile CRDT mantığını satır satır anla. Mülakatta "neden `(lamport, client)` azalan sırada?" ve "delete neden seq tüketmiyor?" gibi sorulara kendi cümlelerinle cevap verebilmelisin.

### Phase 2 — Canlı senkronizasyon (DB'siz)

**Görevler**
- [ ] `packages/protocol`: Bölüm 7'deki mesaj tipleri, zod şemaları, sınır sabitleri.
- [ ] Sunucu: Fastify + `ws`, `join`/`sync`/`update` akışı, bellekte `DocRoom`, yayın. (Kimlik yok; docId URL'den, geçici.)
- [ ] `apps/web`: Vite + React, CodeMirror 6 bağlayıcısı (Bölüm 10.2), `sync/` sınıfı (bağlan, el sıkışma, gönder/al).
- [ ] Playwright e2e: iki tarayıcı bağlamı aynı dokümana eşzamanlı yazıyor → sonunda aynı metin. Ağ gecikmesi enjekte eden bir varyant.
- [ ] `applyUpdate`'in ürettiği `Patch`'lerin editörde doğru göründüğünü doğrulayan birim testler (çok satırlı, emoji, yapıştırma, IME benzeri toplu değişiklik).

**DoD**
- İki+ sekme aynı dokümanda eşzamanlı yazınca yakınsıyor; e2e CI'da yeşil.
- Yankı döngüsü yok (yerel yazım tekrar uzak olarak uygulanmıyor).
- Geçersiz/oversize mesaj bağlantıyı düşürüyor (test var).

### Phase 3 — Hesaplar, dokümanlar, kalıcılık

**Görevler**
- [ ] Drizzle şeması + migrasyonlar (Bölüm 9), `db` katmanı.
- [ ] Kimlik: register/login/logout/me, argon2id, cookie oturumu, CSRF önlemleri, `POST /ws-ticket`.
- [ ] Doküman CRUD, üyelik rolleri, paylaşım linkleri; `join`'de üyelik+rol kontrolü; `doc_replicas` kontrolü.
- [ ] Yazma yolu (Bölüm 8.2): doğrulama → entegrasyon → toplu DB yazımı → commit sonrası ack/yayın.
- [ ] Yükleme yolu: snapshot + kuyruk; snapshot işi (advisory lock ile), Bölüm 8.4.
- [ ] Web: giriş/kayıt sayfaları, doküman listesi, paylaşım diyaloğu, başlık düzenleme.
- [ ] Entegrasyon testleri gerçek Postgres ile (Testcontainers veya CI servis konteyneri).

**DoD**
- Sunucuyu yeniden başlat → doküman aynen geri geliyor (entegrasyon testi).
- Viewer'ın WS ile gönderdiği `update` reddediliyor ve durum değişmiyor (test).
- Başka kullanıcının `clientId`'siyle join denemesi reddediliyor (test).
- "DB'deki `global_seq` sırası nedensel olarak geçerlidir" invariant'ı testle doğrulanıyor.
- Snapshot + kuyruktan yükleme, sıfırdan tam replay ile **aynı** durumu veriyor (property test).

### Phase 4 — Offline, presence, sürümler, undo

**Görevler**
- [ ] `sync/`: outbox + `mid`/`ack`, yeniden bağlanma (backoff + jitter), bağlantı durumu göstergesi.
- [ ] `offline/`: IndexedDB kalıcılığı (Bölüm 10.4), sayfa yenilemede durum ve ack'lenmemiş mesajların kurtarılması.
- [ ] Presence: `awareness` mesajları, `OpRef` çapalı imleçler, renk/isim etiketleri, TTL (Bölüm 10.3).
- [ ] Sürümler: otomatik + etiketli sürüm oluşturma, listeleme, önizleme, geri dönüş (Bölüm 9 sonundaki yöntem).
- [ ] Undo/redo: CM6 `history()` + uzak transaction işaretleme.

**DoD**
- e2e: A çevrimdışı (`context.setOffline(true)`), A ve B düzenler, A geri gelir → kayıpsız yakınsama.
- e2e: sayfa yenilendikten sonra ack'lenmemiş düzenlemeler kaybolmuyor.
- e2e: uzak yazım imleci/seçimi bozmuyor; imleçler doğru konumda.
- e2e: sürüme geri dönüş çalışıyor ve herkeste yakınsıyor; undo yalnızca kendi değişikliğini geri alıyor.

### Phase 5 — Ölçekleme, gözlemlenebilirlik, deploy

**Görevler**
- [ ] Redis pub/sub yayını, `instanceId` ile kendi yankısını ayıklama, uzak update'lerin yalnızca belleğe uygulanması (Bölüm 8.2).
- [ ] Anti-entropy (Bölüm 8.3) + metrik.
- [ ] Prometheus metrikleri, yapılandırılmış loglar, Grafana pano JSON'u (Bölüm 12.1), `/healthz`.
- [ ] Zarif kapanış; istemci yeniden bağlanma fırtınasına dayanıklılık.
- [ ] `deploy/compose.yml`: server ×3, Postgres, Redis, Caddy, Prometheus, Grafana. Dockerfile'lar (çok aşamalı, non-root kullanıcı).
- [ ] CI'da Docker imajı build'i; `deploy.yml` ile VPS'e otomatik dağıtım; alan adı + TLS.
- [ ] Kaos scripti: bir örneği öldür, Redis'i durdur/başlat.

**DoD**
- Farklı sunucu örneklerine bağlı istemciler eşzamanlı yazınca yakınsıyor (e2e/entegrasyon).
- Yük altında bir örneği öldürünce istemciler yeniden bağlanıyor, veri kaybı yok.
- Redis kesintisi sonrası tüm örnekler anti-entropy ile yakınsıyor (kaos testi).
- Canlı URL'de demo çalışıyor; Grafana panosu gerçek metrik gösteriyor.

### Phase 6 — Performans ve ölçüm

**Görevler**
- [ ] `bench/` harness'i ve veri izleri (Bölüm 12.2); v0 için **taban ölçüm**.
- [ ] v1: run-length bloklar + `id → blok` haritası. Diferansiyel testler v0'a karşı yeşil kalmalı.
- [ ] v2: O(log n) indeks↔öğe çevirisi (sıra istatistikli ağaç/B-tree/parçalı liste). Diferansiyel testler yeşil.
- [ ] `encodeState` ikili biçimi (format sürüm numarasıyla, eski JSON'u okuyabilir).
- [ ] k6 senaryoları (Bölüm 12.3); sonuçları topla.
- [ ] `docs/BENCHMARKS.md`: yöntem, tablo, grafik, dürüst yorum; hedefler ADR'de.

**DoD**
- v1 ve v2 rastgele/simülatör testlerinde v0 ile birebir aynı sonucu veriyor.
- Her optimizasyon için "önce/sonra" ölçümü BENCHMARKS.md'de.
- Yük testi sonuçları (p50/p95/p99 yayılma gecikmesi, eşzamanlı kullanıcı sayısı) yazılı; her testin sonunda yakınsama doğrulandı.

### Phase 7 — Sertleştirme ve sunum

**Görevler**
- [ ] Bölüm 11 güvenlik kontrol listesini tek tek gözden geçir; eksik olanlar için test ekle (hız sınırı, rol, boyut sınırları, clientId sahipliği).
- [ ] README (İngilizce): tek cümlelik özet, canlı demo linki, GIF/video, özellik listesi, mimari diyagram (Mermaid), hızlı başlangıç, benchmark özeti, tasarım kararları (ADR bağlantıları).
- [ ] `docs/ARCHITECTURE.md`: veri akışı, yazma yolu, el sıkışma, ölçekleme ve arıza modelleri.
- [ ] Demo dokümanı (ön yüklü örnek), 2 dakikalık ekran kaydı için senaryo.
- [ ] Teknik blog yazısı taslağı: "Building a CRDT text editor from scratch: what I learned" (kavramlar, hatalar, benchmark sonuçları).
- [ ] UI cilası, boş/hata durumları, temel erişilebilirlik (klavye, kontrast). `LICENSE` (MIT). Etiketli ilk sürüm (`v1.0.0`).

**DoD**
- Temiz bir makinede README'yi izleyen biri 10 dakikada projeyi ayağa kaldırabiliyor.
- CI yeşil, canlı demo ayakta, tüm ADR'ler ve BENCHMARKS.md güncel.

### MVP sonrası (sırasıyla)

1. Yorumlar (seçime bağlı, `OpRef` çapalı).
2. Tombstone GC (causal stability) + belleği ölçerek etkisini raporla.
3. Fugue karşılaştırması / interleaving iyileştirmesi.
4. Web Locks ile sahipsiz replika kurtarma.
5. AI özetleme/öneri eklentisi (opsiyonel, çekirdek olgunlaştıktan sonra).

---

## 14. Claude Code için ilk prompt (Plan Mode'da ver)

```text
@docs/PROJECT_PLAN.md dosyasını baştan sona oku. Henüz kod yazma.

1) Phase 0 için ayrıntılı bir uygulama planı çıkar (hangi dosyalar, hangi sürümler, hangi sırayla).
2) Bu planda belirsiz, riskli veya çelişkili bulduğun yerleri listele. Özellikle
   Bölüm 6 (CRDT tasarımı), Bölüm 7 (protokol) ve Bölüm 8.2 (yazma yolu) için
   itirazın veya eksik gördüğün bir nokta varsa gerekçesiyle söyle.
3) Bölüm 3'teki CLAUDE.md taslağını repo bağlamına göre gözden geçir ve öner.

Onayımı almadan dosya oluşturma veya paket kurma. Onay sonrası Phase 0'ı uygula,
Definition of Done maddelerini tek tek doğrula ve sonucu raporla.
```

**Her sonraki phase için şablon:**

```text
@docs/PROJECT_PLAN.md içindeki Phase N'i uygula.
Önce Plan Mode'da: görevleri küçük adımlara böl, hangi testleri önce yazacağını belirt.
Onaydan sonra adım adım ilerle; her adımda testler yeşilken commit at.
Bitirince Definition of Done maddelerini tek tek kanıtla (komut çıktısı veya test adı ile).
Tasarımı değiştirmen gerekirse önce bir ADR taslağı çıkar ve bana sor.
```

**Claude Code ile verimli çalışma ipuçları**

- Phase 1 gibi mantığı zor bölümlerde "önce testi yaz, başarısız olduğunu göster, sonra implementasyonu yaz" iş akışını iste.
- Bir hata ayıklama oturumu uzarsa `/clear` yap, hatalı seed'i ve beklenen/gerçek çıktıyı yeniden ver; uzun bağlam çoğu zaman yardımcı değil zararlı olur.
- Büyük refactor'lardan (v1/v2 optimizasyonu) önce mevcut durumu bir git tag'iyle işaretle.
- Claude'un yazdığı CRDT kodunu kendin de oku. Bulduğun her hata ve öğrendiğin her ayrıntı blog yazın için malzemedir.

---

## 15. Riskler ve önlemler

| Risk | Olasılık | Önlem |
|---|---|---|
| **Kapsam şişmesi** (yorum, zengin metin, AI özellikleri) | Yüksek | MVP listesi Bölüm 2.1'de sabit; MVP bitmeden yeni özellik yok. |
| **CRDT'de ince yakınsama hataları** | Yüksek | Property test + simülatör + diferansiyel test; hata bulunan seed regresyona eklenir. Bu testler yazılmadan sunucu tarafına geçilmez. |
| **Performans darboğazı** (v0'ın O(n) aramaları) | Orta | v0 sadece referanstır; Phase 6'da ölçerek optimize edilir. Erken optimizasyon yapma. |
| **Kodu anlamadan kabul etmek** | Orta | Phase 1 çıktısını satır satır oku, ADR'leri kendi cümlelerinle özetle; mülakatta savunabilmelisin. |
| **Redis/ağ kesintisinde sapma** | Orta | Anti-entropy + kaos testi (Bölüm 8.3). |
| **Zaman yetmemesi** | Orta | Phase 5'teki Kubernetes/ek altyapı zaten kapsam dışı; gerekirse Phase 4'teki sürüm geçmişi UI'ı sadeleştirilebilir. Çekirdek + ölçeklenme + benchmark asla kesilmez. |
| **Deploy/altyapı sürprizleri** | Orta | Phase 5'te erken başla; ilk canlı deploy'u Phase 3 sonunda tek sunucuyla denemek de mümkün. |
| **Benchmark'ta Yjs'ten belirgin yavaş çıkmak** | Yüksek | Sorun değil; sonucu dürüstçe raporla, neden ve ne öğrendiğini yaz. Amaç Yjs'i geçmek değil, anlayışı ve mühendislik disiplinini göstermek. |

---

## 16. Teslim edilecekler (portföy paketi)

1. **GitHub reposu:** temiz commit geçmişi (Conventional Commits), yeşil CI rozeti, İngilizce README.
2. **Canlı demo linki** ve 2 dakikalık ekran kaydı (iki tarayıcı, offline senaryosu, imleçler, sürüm geri dönüşü).
3. **`docs/BENCHMARKS.md`:** yöntem, tablolar, grafikler, yük testi sonuçları.
4. **`docs/adr/`:** CRDT seçimi, silme modeli, kodlama, ölçekleme, tombstone stratejisi kararları.
5. **Teknik blog yazısı.**
6. **CV maddesi şablonu** (köşeli parantezleri **kendi ölçtüğün** değerlerle doldur, tahmini sayı yazma):

> Designed and built a real-time collaborative text editor on a custom sequence CRDT (TypeScript); verified convergence with property-based testing and a deterministic network simulator ([N] fuzz seeds), scaled horizontally across [3] server instances with Redis and Postgres, sustaining [X] concurrent editors on one document at p95 propagation latency of [Y] ms; benchmarked against Yjs on real editing traces.

---

## Ek: Proje boyunca sabit kalan ilkeler

- **Önce doğruluk, sonra hız.** Yanlış ama hızlı bir CRDT işe yaramaz.
- **Ölçmeden optimize etme, ölçmeden iddia etme.**
- **Her önemli karar bir ADR.** Sonradan hatırlamak yerine yaz.
- **Küçük, yeşil adımlar.** Her commit'te testler geçmeli.
- **Sınırlı kapsam.** Çekirdeği çok iyi yapmak, çok özellik eklemekten daha çok etki yaratır.

