const express = require('express');
const mongoose = require('mongoose');
const bodyParser = require('body-parser');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', 1); // Render vb. proxy arkasında https'i doğru algılamak için

// --- OTURUM ÇEREZİ (imzalı, ek paket gerektirmez) ---
if (!process.env.SESSION_SECRET) {
    console.warn("⚠️ SESSION_SECRET tanımlı değil; çerez imzası MONGO_URI üzerinden üretiliyor. Ayrı bir SESSION_SECRET eklemeniz önerilir.");
}
const OTURUM_SECRET = process.env.SESSION_SECRET || process.env.MONGO_URI || 'degistir-beni';
const OTURUM_SURESI_MS = 1000 * 60 * 60 * 24 * 30;      // "Beni hatırla" işaretliyse: 30 gün
// "Beni hatırla" işaretli değilse: 15 dakika işlem yapılmazsa oturum biter (her işlemde süre yenilenir).
// Telefon tarayıcıları kapatılan sekmeleri ve oturum çerezlerini geri yüklediği için
// sunucu "tarayıcı kapandı mı" bilemez; bu yüzden işlem yapılmayan süreye bakılır.
const KISA_OTURUM_SURESI_MS = 1000 * 60 * 15;

function oturumImzala(deger) {
    return crypto.createHmac('sha256', OTURUM_SECRET).update(deger).digest('hex');
}

function oturumCerezOlustur(email, kalici) {
    const payload = Buffer.from(JSON.stringify({ e: email, t: Date.now(), k: kalici ? 1 : 0 })).toString('base64url');
    return `${payload}.${oturumImzala(payload)}`;
}

// 2026-02-30 gibi var olmayan günleri reddeder (JS bunları sessizce ertesi aya kaydırır)
function gercekTarih(t) {
    const d = new Date(t);
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t;
}

function oturumOku(req) {
    const header = req.headers.cookie || '';
    const parca = header.split(';').map(s => s.trim()).find(s => s.startsWith('oturum='));
    if (!parca) return null;
    let deger;
    try { deger = decodeURIComponent(parca.substring('oturum='.length)); } catch (e) { return null; } // bozuk çerez sunucuyu düşürmesin
    const [payload, imza] = deger.split('.');
    if (!payload || !imza) return null;

    const beklenen = oturumImzala(payload);
    const a = Buffer.from(imza);
    const b = Buffer.from(beklenen);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

    try {
        const veri = JSON.parse(Buffer.from(payload, 'base64url').toString());
        // k alanı olmayan eski çerezler (bu özellikten önce verilenler) kalıcı sayılır
        const kalici = veri.k !== 0;
        const sure = kalici ? OTURUM_SURESI_MS : KISA_OTURUM_SURESI_MS;
        if (Date.now() - veri.t > sure) return null;
        return { email: veri.e, kalici };
    } catch (e) {
        return null;
    }
}

function oturumEmailOku(req) {
    const oturum = oturumOku(req);
    return oturum ? oturum.email : null;
}

function oturumCerezYaz(req, res, email, kalici) {
    const secure = req.secure ? '; Secure' : '';
    // Max-Age yoksa tarayıcı çerezi oturum çerezi sayar ve tarayıcı kapanınca siler
    const omur = kalici ? `; Max-Age=${OTURUM_SURESI_MS / 1000}` : '';
    res.setHeader('Set-Cookie', `oturum=${encodeURIComponent(oturumCerezOlustur(email, kalici))}; Path=/; HttpOnly; SameSite=Lax${omur}${secure}`);
}

function oturumCerezSil(req, res) {
    const secure = req.secure ? '; Secure' : '';
    res.setHeader('Set-Cookie', `oturum=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

// Hesap var, askıda değil ve onay beklemiyor mu? (sayfa rotaları için; API'de oturumGerekli aynı kontrolü yapar)
async function hesapAktifMi(email) {
    try {
        const kayit = await User.findOne({ email }, 'askida onayBekliyor').lean();
        return !!kayit && !kayit.askida && !kayit.onayBekliyor;
    } catch (e) { console.error(e); return false; }
}

// API için oturum doğrulama: e-posta istemciden değil, imzalı çerezden alınır
async function oturumGerekli(req, res, next) {
    const oturum = oturumOku(req);
    if (!oturum) {
        return res.status(401).json({ success: false, message: "Oturum süresi doldu, lütfen tekrar giriş yapın." });
    }
    // Hesap silinmişse eski çerez artık işlem yapamaz
    try {
        const kayit = await User.findOne({ email: oturum.email }, 'askida onayBekliyor').lean();
        if (!kayit) {
            oturumCerezSil(req, res);
            return res.status(401).json({ success: false, message: "Hesap bulunamadı, lütfen tekrar giriş yapın." });
        }
        if (kayit.askida) {
            oturumCerezSil(req, res);
            return res.status(401).json({ success: false, message: "Hesabınız askıya alınmış. Yöneticiyle iletişime geçin." });
        }
        if (kayit.onayBekliyor) {
            oturumCerezSil(req, res);
            return res.status(401).json({ success: false, message: "Hesabınız yönetici onayı bekliyor." });
        }
    } catch (e) {
        console.error(e);
        return res.status(500).json({ success: false, message: "Sunucu hatası." });
    }
    req.oturumEmail = oturum.email;
    // Kısa oturumlarda her işlem süreyi yeniler (işlem yapıldığı sürece oturum açık kalır)
    if (!oturum.kalici) oturumCerezYaz(req, res, oturum.email, false);
    next();
}

// KML parçaları genel (küçük) JSON sınırından büyük olabilir: bu yola özel sınır, genel sınırdan önce uygulanır
app.use('/api/harita-kml-parca', bodyParser.json({ limit: '4mb' }));
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
// Panel dosyaları public/ içinde aranır; bulunamazsa proje kökünde de aranır.
// Hiçbiri yoksa sebebi açıkça loglanır.
['panel.css', 'panel.js'].forEach(ad => {
    app.get('/' + ad, (req, res) => {
        const adaylar = [path.join(__dirname, 'public', ad), path.join(__dirname, ad)];
        const bulunan = adaylar.find(p => fs.existsSync(p));
        if (!bulunan) {
            console.error(`❌ ${ad} bulunamadı. Aranan yerler: ${adaylar.join(' , ')}`);
            return res.status(404).send(`/* ${ad} sunucuda bulunamadi */`);
        }
        res.set('Cache-Control', 'no-cache');
        res.sendFile(bulunan);
    });
});

const KDU_ID = process.env.KDU_ID || '14donem';
const KDU_SIFRE = process.env.KDU_SIFRE || 'jandarma123';
// KDU sayfası public/ dışında tutulur; yalnızca giriş yapmış kullanıcıya verilir
app.get('/kdu.html', async (req, res) => {
    const oturum = oturumOku(req);
    if (!oturum) return res.redirect('/');
    if (!(await hesapAktifMi(oturum.email))) { oturumCerezSil(req, res); return res.redirect('/'); }
    res.set('Cache-Control', 'no-store');
    // Kullanıcı uygulamaya zaten doğrulanarak girdiği için ID/şifre alanları hazır gelir.
    // Değerler yalnızca giriş yapmış kullanıcıya, sunucudan eklenir (dosyada saklanmaz).
    fs.readFile(path.join(__dirname, 'kdu', 'kdu.html'), 'utf8', (err, html) => {
        if (err) return res.status(404).send('KDU bulunamadi');
        const giris = JSON.stringify({ id: KDU_ID, sifre: KDU_SIFRE }).replace(/</g, '\\u003c');
        res.type('html').send(html.replace('<head>', '<head><script>window.__KDU_GIRIS=' + giris + ';</script>'));
    });
});

// Harita sayfası: /harita adresinden açılır (konum, MGRS, enlem/boylam, irtifa)
app.get(['/harita', '/harita/'], (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'public', 'harita', 'index.html'));
});

// KDU ekranındaki ID/şifre kontrolü sunucuda yapılır (istemci kodunda şifre tutulmaz).
// Render ortam değişkenleri: KDU_ID ve KDU_SIFRE (tanımlı değilse aşağıdaki varsayılanlar kullanılır).
function kduSabitKarsilastir(girilen, beklenen) {
    const a = crypto.createHash('sha256').update(String(girilen)).digest();
    const b = crypto.createHash('sha256').update(String(beklenen)).digest();
    return crypto.timingSafeEqual(a, b);
}
const kduDenemeler = new Map(); // e-posta -> { sayi, ilk }
app.post('/api/kdu-giris', oturumGerekli, (req, res) => {
    const simdi = Date.now();
    const kayit = kduDenemeler.get(req.oturumEmail);
    if (kayit && simdi - kayit.ilk < 10 * 60 * 1000 && kayit.sayi >= 10) {
        return res.status(429).json({ success: false, message: "Çok fazla deneme, biraz sonra tekrar dene." });
    }
    const id = (req.body && req.body.id) || '';
    const sifre = (req.body && req.body.sifre) || '';
    const idOk = kduSabitKarsilastir(id, KDU_ID);
    const sifreOk = kduSabitKarsilastir(sifre, KDU_SIFRE);
    if (idOk && sifreOk) {
        kduDenemeler.delete(req.oturumEmail);
        return res.json({ success: true });
    }
    if (!kayit || simdi - kayit.ilk >= 10 * 60 * 1000) kduDenemeler.set(req.oturumEmail, { sayi: 1, ilk: simdi });
    else kayit.sayi += 1;
    res.json({ success: false });
});

app.use(express.static(path.join(__dirname, 'public'), { index: false })); // '/' adresini aşağıdaki rota yönetir

const mongoURI = process.env.MONGO_URI;

mongoose.connect(mongoURI, { dbName: 'ucusDB' })
  .then(() => console.log("✔️ [BAŞARILI] ucusDB bağlantısı aktif."))
  .catch(err => console.error("❌ Bağlantı Hatası: ", err));

// --- MONGODB ŞEMALARI ---

const UserSchema = new mongoose.Schema({
    email: String,
    password: String,
    // Kullanıcının en son okuduğu "Yenilikler" sürümü (0 = hiç görmedi)
    gorulenSurum: { type: Number, default: 0 },
    // Yönetici alanları: hesap askıya alma, son giriş zamanı, yönetici notu (kullanıcıya gösterilmez)
    askida: { type: Boolean, default: false },
    // Yeni kayıtlar yönetici onayına kadar giriş yapamaz. Alan olmayan (eski) hesaplar onaylı sayılır.
    onayBekliyor: { type: Boolean, default: false },
    sonGiris: Date,
    yoneticiNotu: String,
    // Kişisel bilgiler (hepsi isteğe bağlı; yalnızca kullanıcının kendisi görür/değiştirir)
    profil: {
        adSoyad: String,
        boy: Number,
        kilo: Number,
        dogumTarihi: String,
        kanGrubu: String,
        donemHedefSaat: Number   // boşsa varsayılan hedef (100 saat) kullanılır
    },
    // Kayıtlı uçuş şablonları (kullanıcı başına en fazla 10)
    sablonlar: [{
        ad: String,
        havaAraciTipi: String,
        egitimTipi: String,
        sure: String,
        gorevAciklamasi: String
    }]
});
const User = mongoose.model('User', UserSchema, 'users');

const ReportDateSchema = new mongoose.Schema({
    userEmail: String,
    alan: String,
    tarih: String
});
const ReportDate = mongoose.model('ReportDate', ReportDateSchema, 'report_dates');

const FlightSchema = new mongoose.Schema({
    userEmail: String,
    tarih: String,
    havaAraciTipi: String,
    egitimTipi: String,
    sure: String,
    gorevAciklamasi: String,
    toplu: { type: Boolean, default: false }
});
const Flight = mongoose.model('Flight', FlightSchema, 'flights');

// Ajanda: kurtarma, nöbet, yangın, izin gibi uçuş dışı kayıtlar (saat/istatistikleri etkilemez)
const AJANDA_TURLERI = ['kurtarma', 'nobet', 'yangin', 'izin', 'diger'];
const AJANDA_LIMITI = 5000;
const AjandaSchema = new mongoose.Schema({
    userEmail: String,
    tur: String,
    baslangic: String,
    bitis: String,
    not: String
});
const Ajanda = mongoose.model('Ajanda', AjandaSchema, 'ajanda');

// Silinen uçuşların çöp kutusu: 30 gün sonra MongoDB kendiliğinden kalıcı olarak siler
const SILINEN_SAKLAMA_GUN = 30;
const TOPLU_SURE_LIMITI_SAAT = 1000;

// "Yenilikler" penceresi: yeni bir güncelleme eklendiğinde sürüm numarası artırılır,
// kullanıcılar bir sonraki girişlerinde pencereyi bir kez görür. Yeni kayıtlara gösterilmez.
const YENILIK_SURUMU = 15;
const YENILIKLER = [
    { baslik: '🏠 Yeni ana ekran', maddeler: [
        '🏠 Giriş yapınca artık önce yeni ana ekran açılır; oradan Logbook, Harita ya da KDU\'ya geçersin. Logbook\'un kendisi hiç değişmedi.',
        '🕐 Üstte telefonunun saatiyle saniye saniye işleyen saat, altında tarih ve bulunduğun yerin koordinatı (derece, dakika, saniye) yazar. Koordinata dokunursan konum anında yenilenir. Konum izni vermezsen son bilinen konum ya da İstanbul kullanılır.',
        '🌅 Bulunduğun yere göre gün doğumu, gün batımı, ayın aydınlık oranı (%) ve ayın saat kaçta tepe noktasından geçtiği (transit) gösterilir. Gündüzse gündüz, geceyse gece teması otomatik açılır.',
        '🌙 Ay grafiği: gün batımından 30 dk önce başlayıp ertesi gün doğumundan 30 dk sonra biten gece boyunca, her saatte ayın ufuktan kaç derece yukarıda olduğunu çizgiyle gösterir. 30°\'nin üstü kırmızı görünür; sarı nokta şu anı işaretler. Ekran çok uzunsa altında ayın anlık yüksekliği ve yönü (azimut) de yazar.',
        '🚁 Bir karta dokununca helikopterli geçiş ekranı açılır; geri dönerken "Ana ekran" yazar. Haritadan, Logbook\'tan ya da KDU\'dan telefonun geri hareketiyle de ana ekrana dönebilirsin.',
        '🔐 Yeni üyelikler yönetici onayından sonra aktif olur. Kayıt olan kişi bunu ekranda görür, onaylanana kadar giriş yapamaz.'
    ]},
    { baslik: '🌍 Harita', maddeler: [
        '🌍 Üstteki 🌍 düğmesiyle açılan harita telefon için hazır: konumunu MGRS, enlem/boylam ve irtifayla gösterir, ilk açılışta ölçek çubuğu 3 km olacak şekilde yakınlaşır.',
        '🔎 Arama çubuğu adres, koordinat ve MGRS\'nin yanında artık kayıtlı noktalarını, VFR noktalarını ve havaalanlarını (ICAO, IATA, ad, şehir) da bulur. İnternet olmasa da bunlar çıkar.',
        '📍 Kendi noktalarını şekil, renk ve boyut seçerek kaydedebilirsin. Noktaları gruplara ayırabilirsin: basılı tutup grup başlığına sürükleyerek taşırsın, "+ Grup ekle" ile yeni grup açarsın, kalem ve çöp kutusuyla grubu düzenler ya da silersin (noktalarla birlikte veya yalnızca grubu). Göz simgesiyle bir grubu haritada gizlersin.',
        '🧭 Rota: noktaları artı işaretiyle ya da rota adının altındaki arama kutusuyla (havaalanı ICAO/ad, VFR noktası, kayıtlı noktalar) tek dokunuşla ekleyip mesafe ve süreyi görürsün. Yeni "Rüzgâr ve yakıt" bölümüyle rüzgâra göre yer hızı, uçulacak yön (HDG), süre ve yakıt/rezerv hesaplanır. Rota boyunca yükselti profili ve ±5 NM koridor da var.',
        '🛩️ Hava sahaları: P/R/D, TMA, eğitim (EĞT), FIR, APP sektörleri, CTR ve VFR noktaları ayrı katmanlar olarak açılıp kapanır; renkler AIP haritasındaki göstergeye göre. Üst üste binen sahalarda ismine dokunduğun sahanın bilgisi açılır.',
        '🗂️ KML dosyaları: Kayıtlarım bölümündeki "KML" sekmesinden en fazla 3 KML dosyası ekleyebilir, adını değiştirebilir, silebilir ve haritada gösterip gizleyebilirsin. Boyut sınırı yoktur. Alanlara, çizgilere ve noktalara dokununca dosyadaki açıklama açılır; süresi dolmuş NOTAM kayıtları otomatik gizlenir.',
        '➕ Havaalanı, VFR noktası ve kayıtlı nokta pencerelerinde "Rotaya ekle" artık yeşil bir simge düğmesi; VFR noktalarında da çıkıyor. Havaalanı penceresindeki CTR yarıçapı kutusu kaldırıldı, CTR\'ler haritada hazır çiziliyor.',
        '✈️ Havaalanları uçak simgesiyle gösterilir: askeri olanlar yeşil, diğerleri turkuaz.'
    ]},
    { baslik: '🆕 Son eklenenler', maddeler: [
        '🚁 Uçuş eklerken eğitim sınıflandırmasına AU(GŞ) seçeneği geldi. AU(SİM) ve AU(GŞ) uçuşları artık her temada sade beyaz yazıyla görünür; NVG gibi gece temalarında gece uçuşu (GGG) gibi yeşil görünmezler.',
        '🔦 Üstteki helikoptere fener (alta doğru soluk ışık) ve arkasında solan duman izi eklendi.',
        '🚁 Üstteki "Uçuş Logbook" satırında zaman zaman küçük bir helikopter geçiyor: logonun altından çıkıp düğmelerin altından sağa doğru uçuyor, sonra geri dönüp logonun altında kayboluyor. Sadece süs; "hareketi azalt" ayarı açıksa görünmez.',
        '🚁 Uçak simgeleri helikopter oldu: uygulamanın logosu, düğmelerdeki simgeler ve ana ekrana eklenen uygulama ikonu artık helikopter. Ana ekrandaki ikon, uygulamayı kaldırıp yeniden eklediğinde değişir.',
        '📅 Ajanda ve takvimde tarihlerin yanında artık gün adı yazıyor (Pzt, Sal… Cmt, Paz). Cumartesi ve Pazar kırmızı görünür; takvimde hafta sonu sütunları da kırmızıdır. NVG temasında kırmızı yerine parlak yeşil vurgu kullanılır.',
        '🗓️ Yeni "🗓️ Ajanda" düğmesi: seçtiğin yılda ay ay ne yaptığını (nöbet, kurtarma, yangın, izin) görürsün. Yıl olarak normal takvim yılı (Ocak–Aralık) esas alınır; Cumartesi ve Pazar günleri ayrı sayılır.',
        '🗓️ Takvim artık ajanda olarak da kullanılıyor: Kurtarma, Nöb. Amir, Yangın, İzin ve Diğer kayıtlarını girebilirsin. Birkaç gün süren kayıtlar için başlangıç ve bitiş seç; kayıtlar saat ve istatistiklerini etkilemez.',
        '🔔 Panelin üstündeki turuncu uyarıları artık ✕ ile kaldırabilirsin. Kırmızı (15 gün ve altı) uyarılar kaldırılamaz. Kaldırdıklarını bandın altındaki "gizli uyarı" bağlantısından geri getirebilirsin.',
        '🚁 Uçuş listesi artık kapalı geliyor: ana ekranda "🚁 Uçuşlarım" şeridine dokununca açılır. Ekran kısaldı, kartlar ve sayaçlar hemen görünür.',
        '📖 Yeni Kılavuz: sağ üstteki ❓ düğmesiyle (ya da Profil → Kılavuz) her özelliğin nasıl kullanıldığını okuyabilir, kelime yazarak arayabilirsin.',
        '📊 İstatistik artık dönem dönem incelenebiliyor: güncel dönem, geçmiş dönemler ve "Tümü" (dönemleri karşılaştırma grafiğiyle).',
        '✅ Muayene, Alet Kart ve Standardizasyon kartlarına dokununca çıkan pencerede "Bugün yenilendi" düğmesi var: tek dokunuşla bugünün tarihi kaydedilir, yanlışlıkla basarsan "Geri al" ile eski tarihe dönersin.',
        '🟢 NVG (gece görüş) teması geldi: sağ üstteki tema düğmesine bastıkça koyu → açık → NVG sırasıyla geçer, seçimin hatırlanır.'
    ]},
    { baslik: '🚁 Uçuş kaydı', maddeler: [
        'Süreyi iPhone tarzı tekerlekle seçersin. 24 saati aşan eskiye dönük süreler için "toplu süre" kutucuğu var, listede "toplu" etiketiyle görünür.',
        'Kayıtlı uçuşları ✏️ Düzenle ile değiştirebilirsin.',
        'Sildiğin uçuş 30 gün boyunca 🗑️ Silinenler\'de bekler; "Geri al" ile ya da Silinenler\'den geri getirebilirsin.',
        'Son uçuşunu tek dokunuşla forma kopyalayabilir, sık yaptığın uçuşları şablon olarak (en fazla 10) kaydedebilirsin.'
    ]},
    { baslik: '📊 Takip ve raporlar', maddeler: [
        'Dönem hedefine kalan saat, ilerleme çubuğu ve hedef için haftalık/günlük ortalama süre gösterilir. Hedefi profilinden kendin belirleyebilirsin.',
        'Süresi yaklaşan sayaçlar ve muayeneler için uyarı bandı çıkar.',
        'GGG uçuşları 🌙 ay, GŞ uçuşları ☀️ güneş renginde listelenir.',
        '🔍 Ara ile yıl, ay, araç ve türe göre filtreleyebilirsin.',
        '📊 İstatistik (dönem dönem ve tüm dönemler) ve 📅 Takvim görünümleri eklendi.',
        '⬇ CSV ve ⬇ PDF ile uçuşlarını dışa aktarabilirsin.'
    ]},
    { baslik: '👤 Hesap ve görünüm', maddeler: [
        'Profil: ad soyad, boy, kilo, doğum tarihi, kan grubu ve şifre değiştirme tek yerde. Bilgileri yalnızca sen görürsün.',
        '"Beni hatırla" ile 30 gün oturum açık kalır; seçmezsen 15 dakika işlem yapılmazsa oturum kapanır.',
        'Tema düğmesiyle koyu, açık ve yeşil NVG (gece görüş) temaları arasında geçiş yapabilirsin. Giriş ve uçuş paneli yeni gece gökyüzü tasarımına kavuştu.',
        'Telefonda 📲 "Ana ekrana ekle" ile Logbook\'u uygulama gibi kullanabilirsin (Profil menüsünden de ulaşırsın).'
    ]}
];
// "Kılavuz": her özelliğin kullanımını anlatan kalıcı yardım listesi. y: true → "yeni" etiketi gösterilir.
// Yeni bir özellik eklendiğinde buraya maddesi de eklenir.
const KILAVUZ = [
    { baslik: '🏠 Ana ekran', maddeler: [
        { b: 'Ana ekran ve kartlar', y: true, m: 'Giriş yapınca önce ana ekran açılır. Büyük "Logbook" kartı uçuş kayıtlarına, "Harita" kartı haritaya, "KDU" kartı KDU sayfasına götürür. Sağ üstteki düğme oturumu kapatır. Logbook, Harita ve KDU\'dan telefonun geri hareketiyle ana ekrana dönebilirsin; uygulamayı açtığında oturumun açıksa doğrudan ana ekran gelir.' },
        { b: 'Saat, tarih ve konum', y: true, m: 'Saat telefonunun saatiyle saniye saniye ilerler. Altında tarih ve bulunduğun yerin koordinatı (derece, dakika, saniye) ve yer adı yazar. Koordinata dokunursan konum o anda yeniden alınır. Konum izni verilmezse son bilinen konum, o da yoksa İstanbul kullanılır; izin vermen daha doğru değerler için önerilir.' },
        { b: 'Gün doğumu, gün batımı ve ay', y: true, m: 'Bulunduğun konuma göre hesaplanır: gün doğumu, gün batımı, ayın aydınlık oranı (%) ve ayın en yüksek noktadan geçtiği saat (AY TRANSİT; ertesi güne sarkıyorsa yanında +1 yazar). Gün doğumu ile gün batımı arasında gündüz teması, dışında gece teması açılır.' },
        { b: 'Ay yüksekliği grafiği', y: true, m: 'Gün batımından 30 dk önce başlayıp ertesi gün doğumundan 30 dk sonra biten gecede, her saat başında ayın ufuktan kaç derece yukarıda olduğunu çizgi olarak gösterir. Soldaki sayılar derece (0°, 30°, 60°), alttaki sayılar saattir; saatler arasındaki küçük çentikler 15 dakikadır. 30°\'nin üzerindeki bölüm kırmızıdır, sarı nokta şu anı gösterir. Ekran yeterince uzunsa grafiğin üstünde ayın anlık yüksekliği ve azimutu da yazar. Ay ufkun altındayken çizgi 0°\'de düz gider.' }
    ]},
    { baslik: '🚁 Uçuş ekleme', maddeler: [
        { b: 'Yeni uçuş nasıl eklenir?', m: 'Ana ekrandaki "🚁 Yeni Uçuş Saati Girmek İçin Tıkla" şeridine dokun, form açılır. Tarihi, hava aracını, eğitim sınıflandırmasını (GGG, GŞ, AU(SİM) ya da AU(GŞ)) ve süreyi seç, istersen görev açıklaması yaz, sonra "🚁 Uçuşu Ekle"ye bas. Kaydetmeden önce onay sorulur. Tarih kutusu her zaman bugünle açılır.' },
        { b: 'Süre nasıl girilir? (⏱️)', m: 'Süre kutusuna dokununca iPhone tarzı bir tekerlek açılır. Saati ve dakikayı parmağınla kaydırarak seç, "Tamam"a bas. Tek bir uçuş en fazla 24 saat olabilir.' },
        { b: '24 saati aşan toplu süre', y: true, m: 'Eski bir dönemden devreden toplam saati girmek istiyorsan süre kutusunun altındaki "24 saati aşan eskiye dönük toplu süre giriyorum" kutucuğunu işaretle. Tekerlek yerine saat ve dakika kutuları açılır (en fazla 1000 saat).\nBöyle kayıtlar listede "toplu" etiketiyle görünür, toplam saate ve dönem saatine dahil olur. İstatistikte uçuş sayısına ve ortalamaya katılmaz, şablon olarak kaydedilemez.' },
        { b: 'Son uçuşu kopyala (📋)', m: 'Form açıldığında en üstte listedeki son uçuşunun özeti ve "Son uçuşu kopyala" düğmesi durur. Basınca hava aracı, eğitim, süre ve açıklama forma yazılır. Tarihi ve süreyi kontrol edip uçuşu eklersin. Aynı tür uçuşları art arda girerken zaman kazandırır.' },
        { b: 'Şablonlar (⭐)', m: 'Sık yaptığın bir uçuşu bir kere forma doldurup "➕ Formdaki bilgileri şablon olarak kaydet"e bas ve ona bir ad ver (en fazla 30 karakter). Şablon, form alanında bir düğme olarak görünür. Dokununca araç, eğitim, süre ve açıklama forma yazılır (tarih bugün kalır). Şablonun yanındaki ✕ ile silinir. En fazla 10 şablon kaydedebilirsin.' }
    ]},
    { baslik: '📋 Uçuş listesi', maddeler: [
        { b: '🚁 Uçuşlarım şeridi', y: true, m: 'Uçuş listesi ana ekranı uzatmasın diye kapalı gelir. "🚁 Uçuşlarım" şeridine dokununca liste açılır, tekrar dokununca kapanır. Şeridin yanında toplam kayıt sayın yazar. 🔍 Ara ile bir filtre uygularsan liste kendiliğinden açılır ve şeritte "12 / 47 kayıt" gibi süzülen sayı görünür. Uçuşu düzenlediğinde ya da sildiğinde liste açık kalır.' },
        { b: 'Uçuşun tam açıklaması', m: 'Listede görev açıklaması kısaltılır. Bir uçuş satırına dokunursan altında tam açıklama açılır, tekrar dokununca kapanır.' },
        { b: '✏️ Uçuşu düzenleme', m: 'Satırdaki "✏️ Düzenle" düğmesi tarihi, hava aracını, eğitimi, süreyi ve açıklamayı değiştirmeni sağlar. "Kaydet"e basınca liste, dönem saati ve sayaçlar yeniden hesaplanır.' },
        { b: '🗑️ Silme ve geri alma', m: 'Silmeden önce onay sorulur. Silince bildirimde "Geri al" düğmesi çıkar, hemen basarsan uçuş yerine döner. Basmasan bile uçuş 30 gün boyunca "🗑️ Silinenler"de bekler, oradan geri getirebilirsin.' },
        { b: '🌙 GGG ve ☀️ GŞ renkleri', m: 'GGG (gece görüş gözlüğü) uçuşları gece renginde ve 🌙 simgesiyle, GŞ (gündüz) uçuşları güneş renginde ve ☀️ simgesiyle listelenir. AU(SİM) ve AU(GŞ) uçuşları sade, beyaz yazıyla görünür (hangi tema olursa olsun gece uçuşu gibi görünmezler). Böylece uçuş türlerini bir bakışta ayırt edersin.' },
        { b: 'Sayfalar', m: 'Açık liste her sayfada 10 uçuş gösterir. Listenin altındaki sayı düğmeleriyle diğer sayfalara geçersin.' }
    ]},
    { baslik: '🔍 Arama ve raporlar', maddeler: [
        { b: '🔍 Ara (filtre)', m: 'Araç çubuğundaki "🔍 Ara" bir kutu açar. Yıl (1 Eylül dönemine göre), ay, hava aracı ve uçuş türüne göre listeyi süzersin, "Filtreyi Uygula"ya basarsın. Altta "Filtrelenen Süre" toplamı görünür. "Temizle" bütün seçimleri sıfırlar.' },
        { b: '📊 İstatistik ve dönem seçici', y: true, m: 'Üstte dönem düğmeleri bulunur: güncel dönem, geçmiş dönemler ve "Tümü". Seçilen dönem için toplam saat, uçuş sayısı, ortalama süre, aylık grafik (Eylül\'den Ağustos\'a), GGG/GŞ/Sim dağılımı ve hava aracına göre dağılım gösterilir. "Tümü" seçilince dönemleri yan yana karşılaştıran bir grafik çıkar.' },
        { b: '📅 Takvim', m: 'Ay ay gezilen bir takvimdir, uçuş yapılan günler işaretlidir. Bir güne dokununca o günün uçuşları ve ajanda kayıtları alta listelenir. "➕ Bu güne uçuş ekle" düğmesi tarihi forma yazar, diğer bilgileri sen doldurursun. "Bugün" düğmesi bugünün ayına döner.' },
        { b: '🗓️ Ajanda (Kurtarma, Nöb. Amir, Yangın, İzin)', y: true, m: 'Takvimde bir güne dokun, "🗓️ Ajanda ekle"ye bas. Türü seç (🚑 Kurtarma, 🛡️ Nöb. Amir, 🔥 Yangın, 🏖️ İzin, 📌 Diğer), istersen kısa not yaz. Birkaç gün süren nöbet ya da izin için başlangıç ve bitiş tarihini ayrı seç; aradaki bütün günler işaretlenir. Günlerde türüne göre renkli çizgi görünür. Kaydın yanındaki ✏️ ile düzeltir, 🗑️ ile (onay sorulduktan sonra) silersin. Ajanda hesabına kaydedilir, her cihazda aynıdır. Uçuş saatini, istatistiği, dönem hedefini ve sayaçları hiç etkilemez.' },
        { b: '🗓️ Ajanda penceresi (ay ay özet)', y: true, m: 'Ana ekrandaki "🗓️ Ajanda" düğmesiyle açılır. Üstte yıl seçilir (normal takvim yılı, Ocak–Aralık; birden fazla yıl varsa "Tümü" de çıkar). Önce yılın toplamı görünür: Kurtarma, Nöb. Amir, Yangın, İzin ve Diğer için kaç kayıt ve kaç gün olduğu; Kurtarma, Nöb. Amir ve Yangın satırlarında kaç Cumartesi ve kaç Pazar gününe denk geldiği ayrı ayrı yazar, en altta üçünün toplamı vardır. Altında Ocak\u2019tan Aralık\u2019a ay ay liste vardır; her ayda türlerin gün sayıları ve hafta sonu günleri görünür. Bir aya dokununca o ayın kayıtları tarih sırasıyla açılır ve oradan ✏️ ile düzeltebilirsin. Kayıtların tarihinin yanında gün adı yazar, Cumartesi ve Pazar kırmızı görünür (takvimde de aynı; NVG temasında parlak yeşil). Kayıt eklerken ya da düzenlerken seçtiğin tarihin altında günün adı çıkar. Birkaç gün süren kayıtlar gün gün sayılır. Resmi tatiller hafta sonu olarak sayılmaz. İzin için gün sayısı yazar ve toplama girmez.' },
        { b: '🚁 Helikopter animasyonu', y: true, m: 'Ana ekranın en üstündeki "Uçuş Logbook" satırında küçük bir helikopter zaman zaman geçer: logonun altından çıkar, ❓ ve tema düğmelerinin altından sağa doğru uçar, sonra ters yönde geri gelip logonun altında kaybolur. Altında soluk bir fener ışığı, arkasında solan bir duman izi vardır. Tıklamaları engellemez, sadece süstür. Telefonunun "hareketi azalt" ayarı açıksa görünmez.' },
        { b: '🗑️ Silinenler', m: 'Sildiğin uçuşlar 30 gün saklanır. Her satırda kalıcı silinmeye kaç gün kaldığı yazar. "Geri yükle" uçuşu listeye döndürür, "Kalıcı sil" onay sorduktan sonra tamamen siler. 30 gün dolunca kayıt kendiliğinden silinir.' },
        { b: '⬇ CSV ve ⬇ PDF', m: 'CSV, uçuşlarını Excel gibi programlarda açabileceğin bir dosya olarak indirir. PDF, yazdırma penceresini açar, orada "PDF olarak kaydet"i seçersin. İkisi de ekranda o an süzülen listeyi (filtre uyguladıysan yalnızca onu) kapsar.' },
        { b: '📟 KDU', m: 'KDU sayfasını yeni bir sekmede açar.' }
    ]},
    { baslik: '⏳ Dönem ve hedef', maddeler: [
        { b: 'Toplam saat ve dönem saati', m: 'Mavi kartta solda tüm zamanların toplam uçuş saatin, sağda güncel dönemin (1 Eylül - 31 Ağustos) saati yazar. Parantez içindeki süre hedefe kalan saattir. Dönem etiketindeki 🔍\'ye dokunursan o dönemdeki uçuşlar listelenir.' },
        { b: 'Hedef ve ilerleme çubuğu', m: 'Çubuk, dönem hedefinin yüzde kaçını tamamladığını gösterir. Altındaki not dönemin bitmesine kaç gün/hafta kaldığını ve hedefi tutturmak için haftada ve günde ortalama ne kadar uçman gerektiğini söyler. Hedef tamamlanınca tebrik mesajı çıkar.' },
        { b: 'Hedefi değiştirme', m: 'Profil penceresindeki "Dönem Hedefi (saat)" alanına kendi hedefini yazabilirsin (10 ile 1000 saat arası). Boş bırakırsan varsayılan 100 saat kullanılır.' }
    ]},
    { baslik: '📆 Sayaçlar ve süreler', maddeler: [
        { b: '🌙 GGG sayacı (60 gün)', m: 'Son gerçek GGG uçuşundan sonra 60 gün gecerlilik sayar (simülatör uçuşları sayılmaz). Kalan gün yeşilse 30\'dan fazla, turuncuysa 16-30, kırmızıysa 15 ve altıdır. Karta dokunursan tüm hava araçlarının durumu ayrı ayrı görünür.' },
        { b: '☀️ Son uçuş sayacı (60 gün)', m: 'Son gerçek uçuşundan sonra 60 gün sayar, renkleri GGG sayacıyla aynıdır. Karta dokununca her hava aracı için ayrı durumu görürsün.' },
        { b: 'Muayene, Alet Kart ve Standardizasyon', m: 'Kartlara dokununca son yapıldığı tarihi girebilirsin. 1 Yıllık Muayene, Alet Kart ve Standardizasyon için 1 yıl, 4 Yıllık Muayene için 4 yıl sonrası hesaplanır. Kartta kalan gün ve "Son Tarih" yazar. Kalan süre 90 günün altına inince kart kırmızıya döner.' },
        { b: '✅ Bugün yenilendi', y: true, m: 'Muayene, Alet Kart ya da Standardizasyon kartına dokununca açılan pencerede "✅ Bugün yenilendi" düğmesi vardır. Basınca bugünün tarihi tek dokunuşla kaydedilir. Yanlışlıkla bastıysan çıkan bildirimdeki "Geri al" önceki tarihi geri getirir. Tarihi kendin seçmek istersen aynı pencerede tarih kutusu da durur.' },
        { b: 'Uyarı bandı', m: 'Panelin üstünde, son tarihine 30 günden az kalan muayene, alet kart, standardizasyon ve 60 günlük sayaçlar için bir uyarı bandı çıkar. 15 gün ve altı kırmızı, diğerleri turuncudur. Turuncu uyarıları satırdaki ✕ ile kaldırabilirsin (bu telefonda hatırlanır); kırmızı uyarılar kaldırılamaz. Kaldırdıklarını bandın altındaki "gizli uyarı" bağlantısıyla geri getirirsin. Tarihi yenilersen ya da uyarı kırmızıya dönerse yeniden görünür. İlk uyarı görünür, "daha fazla uyarı" bağlantısı diğerlerini açar.' }
    ]},
    { baslik: '👤 Hesap', maddeler: [
        { b: '👤 Profil', m: 'Mavi kartın altındaki adına (ad girmediysen e-postana) dokun. Ad soyad, boy, kilo, doğum tarihi, kan grubu ve dönem hedefini girip "Kaydet"e basarsın. Bu bilgiler isteğe bağlıdır ve yalnızca sen görürsün.' },
        { b: '🔐 Şifre değiştirme', m: 'Profil penceresindeki "🔐 Şifre" sekmesinde mevcut şifreni ve yeni şifreni (en az 8 karakter, 1 büyük harf, 1 rakam) iki kez yazarsın, "Güncelle"ye basarsın.' },
        { b: 'Oturum ve "Beni hatırla"', m: 'Giriş ekranında "Beni hatırla"yı işaretlersen oturumun 30 gün açık kalır. İşaretlemezsen 15 dakika işlem yapmazsan güvenlik için oturum kapanır. Kendi isteğinle çıkmak için mavi karttaki "Çıkış"a bas.' }
    ]},
    { baslik: '🎨 Görünüm ve telefon', maddeler: [
        { b: 'Temalar: koyu, açık, NVG', y: true, m: 'Sağ üstteki tema düğmesine her basışta sırayla 🌙 koyu, ☀️ açık ve yeşil NVG (gece görüş) teması gelir. Seçtiğin tema bu cihazda hatırlanır.' },
        { b: '📲 Ana ekrana ekleme', m: 'Android\'de telefon uygun olduğunda bir ekleme kartı çıkar, "Ekle"ye basman yeter. iPhone\'da Safari\'de alttaki Paylaş düğmesine dokun, "Ana Ekrana Ekle"yi seç. Daha sonra tekrar görmek için Profil penceresindeki "📲 Uygulamayı ana ekrana ekle" düğmesine bas. Uygulama gibi tam ekran açılır.' },
        { b: '✨ Yenilikler', m: 'Güncellemelerde eklenen özelliklerin listesidir. İlk girişte kendiliğinden çıkar, istediğin zaman buradan ya da Profil penceresinden tekrar açabilirsin.', d: { e: 'yenilik-ac', t: '✨ Yenilikleri göster' } },
        { b: '📖 Bu kılavuz', y: true, m: 'Sağ üstteki ❓ düğmesi ya da Profil penceresindeki "📖 Kılavuz" bu listeyi açar. Bir başlığa dokununca açıklaması açılır. Üstteki kutuya bir kelime yazarsan (örneğin "geri al", "pdf", "tema") ilgili maddeler süzülür.' }
    ]},
    { baslik: '🌍 Harita', maddeler: [
        { b: 'Haritayı açma ve konum', y: true, m: 'Üstteki 🌍 düğmesi haritayı yeni sekmede açar. Konumun MGRS, enlem/boylam ve irtifayla alt panelde görünür. İlk açılışta harita, ölçek çubuğu 3 km gösterecek şekilde konumuna yakınlaşır. Ekranın ortasındaki artı işaretinin üst kolu (kırmızı kesikli, ucunda K) gerçek kuzeyi gösterir.' },
        { b: 'Arama', y: true, m: 'Arama çubuğuna adres, koordinat (39.6, 27.0 gibi) ya da MGRS yazabilirsin. Kayıtlı noktalarının adı ya da grup adı, VFR noktası adı ve havaalanının ICAO kodu, IATA kodu, adı veya şehri de bulunur; bunlar internet olmadan da listelenir ve adres sonuçlarının üstünde çıkar.' },
        { b: 'Nokta kaydetme', y: true, m: 'Artı işaretini istediğin yere getirip "Nokta ekle"ye dokun ya da arama sonucundaki pencereden "Nokta olarak kaydet"i seç. Ad, not, grup, renk, şekil, şekil boyutu ve yazı boyutunu seçebilirsin. Bir noktaya dokununca açılan pencerede düzenleyebilir, yeşil simgeli düğmeyle rotaya ekleyebilir ya da silebilirsin. Havaalanı ve VFR noktası pencerelerinde de aynı yeşil "rotaya ekle" düğmesi bulunur.' },
        { b: 'Noktaları gruplama', y: true, m: 'Kayıt listesinde noktalar gruplar altında görünür. Kayıt penceresindeki "Grup" listesinden grup seçer ya da "Yeni…" ile yeni grup açarsın. Listede "+ Grup ekle" boş grup açar. Bir noktaya yarım saniye basılı tutup grup başlığının üstüne sürükleyip bırakırsan o gruba geçer; "Grupsuz" başlığına bırakırsan gruptan çıkar. Başlıktaki kalemle grubun adını değiştirir, çöp kutusuyla silersin: silerken noktalarla birlikte ya da yalnızca grubu silmeyi seçersin. Göz simgesi grubun noktalarını haritada gizler. Boş gruplar yalnızca bu cihazda tutulur.' },
        { b: 'Rota, rüzgâr ve yakıt', y: true, m: 'Rota düğmesiyle rota oluşturursun. Nokta eklemek için artı işaretini istediğin yere getirip yeşil düğmeye basabilir ya da rota adının altındaki "Nokta ara ve ekle" kutusuna ICAO kodu, havaalanı adı, VFR noktası ya da kayıtlı nokta adı yazıp sonuca dokunabilirsin (Enter ilk sonucu ekler). Rotada toplam mesafe, süre ve her bacağın kerteriz/mesafesi görünür. "Rüzgâr ve yakıt" bölümüne rüzgârın geldiği gerçek yönü, rüzgâr hızını, saatlik yakıt tüketimini ve rezerv süresini girersen her bacak için yer hızı (GS), uçulacak yön (HDG) ve süre, toplamda yakıt ve rezerv hesaplanır. Hız alanı gerçek hava hızıdır (TAS). Rüzgâr tek değerdir, tüm rotada aynı kabul edilir ve yön gerçek kuzeye göredir. Dağ simgesi rota boyunca yükselti profilini, koridor düğmesi ±5 NM şeridi gösterir.' },
        { b: 'Hava sahası katmanları', y: true, m: 'Katman düğmesinden (üstte) harita türünü ve ek katmanları seçersin: LT (havaalanları), TMA, P/R/D, EĞT (eğitim ve spor sahaları), FIR, APP, VFR ve CTR. Renkler AIP haritasındaki göstergeye uyar. Bir sahaya ya da ismine dokununca bilgi penceresi açılır; üst üste binen sahalarda ismine dokunduğun sahanın bilgisi gelir. VFR katmanı, AIP VFR haritalarındaki zorunlu bildirim noktalarını yıldız olarak gösterir (şu an eklenen havaalanları için).' },
        { b: 'KML dosyaları', y: true, m: 'Kayıtlarım penceresindeki "KML" sekmesinden en fazla 3 KML dosyası (Google Earth biçimi) ekleyebilirsin; dosya boyutu sınırı yoktur, büyük dosyalar parça parça yüklenir. Her dosyanın adını kalemle değiştirir, çöp kutusuyla silersin. Göz simgesi dosyayı haritada gösterir veya gizler; dosya adına dokunursan harita dosyanın üstüne yaklaşır. Alan, çizgi ve noktalara dokununca ad ve açıklama açılır. Açıklamasında NOTAM tarihleri (B ve C satırı) bulunan kayıtlardan süresi dolmuş olanlar otomatik gizlenir. Dosyalar yalnızca senin hesabında durur. NOTAM gibi resmî bilgiler için dosya anlık görüntüdür; uçuştan önce AIS\'ten doğrula.' },
        { b: 'Havaalanı simgeleri', m: 'Havaalanları uçak simgesiyle gösterilir: askeri olanlar yeşil, diğerleri turkuaz. CTR katmanı açıkken CTR sınırları da çizilir; havaalanı penceresinde CTR yarıçapı girişi yoktur, CTR\'ler hazır gelir.' }
    ]}
];
const DeletedFlightSchema = new mongoose.Schema({
    userEmail: String,
    tarih: String,
    havaAraciTipi: String,
    egitimTipi: String,
    sure: String,
    gorevAciklamasi: String,
    toplu: { type: Boolean, default: false },
    silinmeTarihi: { type: Date, default: Date.now, expires: 60 * 60 * 24 * SILINEN_SAKLAMA_GUN }
});
const DeletedFlight = mongoose.model('DeletedFlight', DeletedFlightSchema, 'silinen_ucuslar');

// Yönetici duyurusu: kullanıcıların panelinde üstte bir bant olarak görünür (tek aktif duyuru)
const DUYURU_MAX_KARAKTER = 300;
const DuyuruSchema = new mongoose.Schema({
    metin: String,
    yazar: String,
    tarih: { type: Date, default: Date.now }
});
const Duyuru = mongoose.model('Duyuru', DuyuruSchema, 'duyuru');
async function aktifDuyuruGetir() {
    try {
        const d = await Duyuru.findOne().sort({ tarih: -1 }).lean();
        if (!d || !d.metin) return null;
        return { id: String(new Date(d.tarih).getTime()), metin: String(d.metin) };
    } catch (e) {
        console.error('Duyuru okunamadı:', e);
        return null;
    }
}

// Yönetici işlemlerinin kaydı (kim, ne zaman, neyi değiştirdi)
const AdminLogSchema = new mongoose.Schema({
    admin: String,
    islem: String,
    hedef: String,
    detay: String,
    zaman: { type: Date, default: Date.now }
});
const AdminLog = mongoose.model('AdminLog', AdminLogSchema, 'admin_logs');

// Yönetici hesapları: ADMIN_EMAIL ortam değişkeni (virgülle birden fazla yazılabilir)
const ADMIN_EMAILLERI = (process.env.ADMIN_EMAIL || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
if (!ADMIN_EMAILLERI.length) {
    console.warn("⚠️ ADMIN_EMAIL tanımlı değil; yönetim paneli kapalı.");
}
function adminMi(email) {
    return !!email && ADMIN_EMAILLERI.includes(String(email).toLowerCase());
}


// --- SABİTLER ---

const DONEM_HEDEF_SAAT = 100; // hedefi belirlenmemiş herkes için varsayılan (profilinden değiştirilebilir)
const IZINLI_TARIH_ALANLARI = ['muayene1Tarih', 'muayene4Tarih', 'aletKartTarih', 'standTarih'];
const HAVA_ARACLARI_LISTESI = ['s70', 's70i', 't70', 'atak', 'mi17', 'gökbey', 'cayrokopter', 'ab-205'];
const EGITIM_TIPLERI = ['ggg', 'gş', 'au(sim)', 'au(gş)'];
const KAN_GRUPLARI = ['A Rh+', 'A Rh-', 'B Rh+', 'B Rh-', 'AB Rh+', 'AB Rh-', '0 Rh+', '0 Rh-'];
const AYLAR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];

const RENK_KIRMIZI = '#e74c3c';
const RENK_TURUNCU = '#e67e22';
const RENK_YESIL = '#2ecc71';


// --- GÜVENLİK YARDIMCILARI ---

// Kullanıcıdan gelen her metin HTML'e basılmadan önce buradan geçer
function esc(deger) {
    return String(deger === undefined || deger === null ? '' : deger)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// <script type="application/json"> içine güvenle gömülecek JSON
function jsonGuvenli(nesne) {
    return JSON.stringify(nesne)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .split('\u2028').join('\\u2028')
        .split('\u2029').join('\\u2029');
}

function metinMi(v) {
    return typeof v === 'string';
}


// --- YARDIMCI FONKSİYONLAR ---

// "2:10", "2.5", "2,5" biçimlerini dakikaya çevirir; geçersizse null döner
function sureyiDakikayaCevir(girdi) {
    if (girdi === undefined || girdi === null) return null;
    const s = String(girdi).trim().replace(',', '.');
    if (!s) return null;

    if (s.includes(':')) {
        const [saatStr, dakikaStr = ''] = s.split(':');
        const saat = Number(saatStr);
        const dakika = Number(dakikaStr === '' ? 0 : dakikaStr);
        if (!Number.isFinite(saat) || !Number.isFinite(dakika) || saat < 0 || dakika < 0) return null;
        return Math.round(saat * 60 + dakika);
    }

    const sayi = Number(s);
    if (!Number.isFinite(sayi) || sayi < 0) return null;
    return Math.round(sayi * 60);
}

function dakikayiSaatMetnine(toplamDakika) {
    const saat = Math.floor(toplamDakika / 60);
    const dakika = toplamDakika % 60;
    return `${saat.toString().padStart(2, '0')}:${dakika.toString().padStart(2, '0')}`;
}

function sureMetniDakika(sure) {
    if (sure && sure.includes(':')) {
        const [saat, dakika] = sure.split(':').map(Number);
        return (saat || 0) * 60 + (dakika || 0);
    }
    return 0;
}

function hesaplaToplamSaat(flights) {
    let toplamDakika = 0;
    flights.forEach(f => { toplamDakika += sureMetniDakika(f.sure); });
    return dakikayiSaatMetnine(toplamDakika);
}

function hesaplaAktifDonemSaati(flights, hedefSaat) {
    hedefSaat = hedefSaat || DONEM_HEDEF_SAAT;
    const simdi = new Date();
    const buYil = simdi.getFullYear();
    const eylulSiniri = new Date(buYil, 8, 1);

    let aktifDonemYili = buYil;
    if (simdi >= eylulSiniri) {
        aktifDonemYili = buYil + 1;
    }

    const baslangicTarihi = new Date((aktifDonemYili - 1), 8, 1);
    const bitisTarihi = new Date(aktifDonemYili, 8, 1);

    let toplamDakika = 0;
    let donemUcuslari = [];

    flights.forEach(f => {
        if (f.tarih) {
            const ucusTarihi = new Date(f.tarih);
            if (ucusTarihi >= baslangicTarihi && ucusTarihi < bitisTarihi) {
                donemUcuslari.push(f);
                toplamDakika += sureMetniDakika(f.sure);
            }
        }
    });

    // Dönem hedefi: varsayılan 100 saat. Güncel dönem saati düşülerek kalan süre bulunur.
    const kalanDakika = Math.max(0, (hedefSaat * 60) - toplamDakika);

    // İlerleme çubuğu ve tempo bilgisi
    const yuzde = Math.min(100, Math.floor((toplamDakika / (hedefSaat * 60)) * 100));
    const kalanGun = Math.max(0, Math.ceil((bitisTarihi.getTime() - simdi.getTime()) / (1000 * 3600 * 24)));
    let tempo = '';
    if (kalanDakika === 0) {
        tempo = 'Dönem hedefi tamamlandı. 🎉';
    } else if (kalanGun > 0) {
        const sureMetni = (dk) => dk >= 60
            ? `${Math.floor(dk / 60)} sa ${dk % 60} dk`
            : `${dk} dk`;
        const kalanHafta = Math.max(1, Math.ceil(kalanGun / 7));
        const haftalikDk = Math.ceil(kalanDakika / Math.max(1, kalanGun / 7));
        const gunlukDk = Math.ceil(kalanDakika / kalanGun);
        tempo = `Dönem bitimine ${kalanGun} gün (${kalanHafta} hafta) var. Hedef için haftada ortalama ~${sureMetni(haftalikDk)} (günde ~${sureMetni(gunlukDk)}) yeterli.`;
    }

    return {
        yil: aktifDonemYili,
        sure: dakikayiSaatMetnine(toplamDakika),
        kalan: dakikayiSaatMetnine(kalanDakika),
        donemUcuslari: donemUcuslari,
        yuzde: yuzde,
        tempo: tempo,
        hedef: hedefSaat
    };
}

function getGunFarki(hedefTarih) {
    if (!hedefTarih) return null;
    const bugun = new Date();
    const hedef = new Date(hedefTarih);
    const zamanFarki = hedef.getTime() - bugun.getTime();
    return Math.ceil(zamanFarki / (1000 * 3600 * 24));
}

function formatTRTarih(dateObj) {
    const d = new Date(dateObj);
    if (isNaN(d.getTime())) return "";
    return `${d.getDate().toString().padStart(2, '0')}.${(d.getMonth() + 1).toString().padStart(2, '0')}.${d.getFullYear()}`;
}

function formatKalanGunMetni(kalanGun) {
    if (kalanGun < 0) {
        return "60 günden fazla";
    }
    return `${kalanGun} Gün`;
}

// 60 günlük sayaçlar: 15 gün ve altı kırmızı, 16-30 gün turuncu, üstü yeşil
function sayacRengi(kalanGun) {
    if (kalanGun <= 15) return RENK_KIRMIZI;
    if (kalanGun <= 30) return RENK_TURUNCU;
    return RENK_YESIL;
}

function hesaplaGggVeSonUcusDurumu(flights) {
    const gercekUcuslar = flights.filter(f => f.egitimTipi !== 'au(sim)');

    const sonUcus = gercekUcuslar[0];
    const sonGggUcus = gercekUcuslar.find(f => f.egitimTipi === 'ggg');

    const sonUcusTarihStr = sonUcus ? sonUcus.tarih : new Date().toISOString().split('T')[0];
    const sonGggTarihStr = sonGggUcus ? sonGggUcus.tarih : new Date().toISOString().split('T')[0];

    const hedefGgg = new Date(sonGggTarihStr); hedefGgg.setDate(hedefGgg.getDate() + 60);
    const hedefSonUcus = new Date(sonUcusTarihStr); hedefSonUcus.setDate(hedefSonUcus.getDate() + 60);

    const kalanGgg = getGunFarki(hedefGgg);
    const kalanSonUcus = getGunFarki(hedefSonUcus);

    return {
        kalanGgg: formatKalanGunMetni(kalanGgg),
        hedefGggStr: formatTRTarih(hedefGgg),
        renkGgg: sayacRengi(kalanGgg),
        kalanSonUcus: formatKalanGunMetni(kalanSonUcus),
        hedefSonUcusStr: formatTRTarih(hedefSonUcus),
        renkSonUcus: sayacRengi(kalanSonUcus)
    };
}

function hesaplaAracaGoreDetayliDurum(flights) {
    let sonuc = { ggg: {}, sonUcus: {} };

    const gercekUcuslar = flights.filter(f => f.egitimTipi !== 'au(sim)');

    HAVA_ARACLARI_LISTESI.forEach(arac => {
        const aracGggUcuslari = gercekUcuslar.filter(f => f.havaAraciTipi === arac && f.egitimTipi === 'ggg');
        const sonGgg = aracGggUcuslari[0];

        if (sonGgg) {
            const hedef = new Date(sonGgg.tarih);
            hedef.setDate(hedef.getDate() + 60);
            const kalan = getGunFarki(hedef);
            sonuc.ggg[arac] = {
                tarih: formatTRTarih(sonGgg.tarih),
                kalanGunStr: formatKalanGunMetni(kalan),
                renk: sayacRengi(kalan)
            };
        } else {
            sonuc.ggg[arac] = { yok: true };
        }

        const aracTumGercekUcuslari = gercekUcuslar.filter(f => f.havaAraciTipi === arac);
        const sonGenel = aracTumGercekUcuslari[0];

        if (sonGenel) {
            const hedef = new Date(sonGenel.tarih);
            hedef.setDate(hedef.getDate() + 60);
            const kalan = getGunFarki(hedef);
            sonuc.sonUcus[arac] = {
                tarih: formatTRTarih(sonGenel.tarih),
                tip: (sonGenel.egitimTipi || '').toUpperCase(),
                kalanGunStr: formatKalanGunMetni(kalan),
                renk: sayacRengi(kalan)
            };
        } else {
            sonuc.sonUcus[arac] = { yok: true };
        }
    });

    return sonuc;
}


// Yaklaşan süreler (30 gün ve altı) için uyarı listesi
const UYARI_ESIGI_GUN = 30;
function hesaplaUyarilar(flights, kayitliTarihler) {
    const liste = [];
    const ekle = (simge, metin, kalan, hedef) => {
        const gun = hedef && !isNaN(hedef.getTime()) ? hedef.toISOString().slice(0, 10) : '';
        liste.push({ simge, metin, kalan, seviye: kalan <= 15 ? 'k' : 't', anahtar: `${metin}|${gun}` });
    };

    // Tarihli belgeler: süresi dolmuşsa da gösterilir
    const belgeler = [
        ['muayene1Tarih', 1, '1 Yıllık Muayene'],
        ['muayene4Tarih', 4, '4 Yıllık Muayene'],
        ['aletKartTarih', 1, 'Alet Kart'],
        ['standTarih', 1, 'Standardizasyon']
    ];
    belgeler.forEach(([alan, yil, etiket]) => {
        const kayit = (kayitliTarihler || []).find(t => t.alan === alan);
        if (!kayit || !kayit.tarih) return;
        const hedef = new Date(kayit.tarih);
        if (isNaN(hedef.getTime())) return;
        hedef.setFullYear(hedef.getFullYear() + yil);
        const kalan = getGunFarki(hedef);
        if (kalan <= UYARI_ESIGI_GUN) ekle('⚠️', etiket, kalan, hedef);
    });

    // 60 günlük sayaçlar: araç bazında, süresi dolmak üzere olanlar (dolmuşlar gürültü yapmasın diye gösterilmez)
    const gercek = flights.filter(f => f.egitimTipi !== 'au(sim)');
    HAVA_ARACLARI_LISTESI.forEach(arac => {
        const sonGgg = gercek.find(f => f.havaAraciTipi === arac && f.egitimTipi === 'ggg');
        if (sonGgg) {
            const h = new Date(sonGgg.tarih); h.setDate(h.getDate() + 60);
            const k = getGunFarki(h);
            if (k >= 0 && k <= UYARI_ESIGI_GUN) ekle('🌙', `GGG sayacı (${arac.toUpperCase()})`, k, h);
        }
        const sonGenel = gercek.find(f => f.havaAraciTipi === arac);
        if (sonGenel) {
            const h = new Date(sonGenel.tarih); h.setDate(h.getDate() + 60);
            const k = getGunFarki(h);
            if (k >= 0 && k <= UYARI_ESIGI_GUN) ekle('⏳', `Son uçuş sayacı (${arac.toUpperCase()})`, k, h);
        }
    });

    liste.sort((a, b) => a.kalan - b.kalan);
    return liste.slice(0, 6);
}

function ajandaListesiHazirla(ajanda) {
    return (ajanda || []).map(a => ({
        id: String(a._id),
        tur: a.tur || 'diger',
        b: a.baslangic || '',
        s: a.bitis || a.baslangic || '',
        not: a.not || ''
    })).sort((x, y) => x.b.localeCompare(y.b));
}

function sablonListesiHazirla(sablonlar) {
    return (sablonlar || []).map(t => ({
        id: String(t._id),
        ad: t.ad || '',
        havaAraciTipi: t.havaAraciTipi || '',
        egitimTipi: t.egitimTipi || '',
        sure: t.sure || '',
        gorevAciklamasi: t.gorevAciklamasi || ''
    }));
}

function uyariBandiHtml(uyarilar) {
    if (!uyarilar.length) return '';
    const satir = (u) => {
        const sag = u.kalan < 0 ? 'Süresi doldu' : (u.kalan === 0 ? 'Bugün doluyor' : `${u.kalan} gün kaldı`);
        return `<div class="uyari-satiri uy-${u.seviye}" data-anahtar="${esc(u.anahtar)}"><span aria-hidden="true">${u.simge}</span><span>${esc(u.metin)}</span><b>${esc(sag)}</b></div>`;
    };
    const geri = uyarilar.slice(1);
    return `<div class="uyari-alani" role="status">${satir(uyarilar[0])}${geri.length ? `<button type="button" class="uyari-daha" data-eylem="uyari-ac" aria-expanded="false">▼ ${geri.length} uyarı daha</button><div class="uyari-gizli" hidden>${geri.map(satir).join('')}</div>` : ''}</div>`;
}


// --- PANEL HTML ÜRETİMİ ---
// Tüm dinamik değerler esc() ile kaçışlanır. Stil ve istemci kodu public/panel.css ve public/panel.js içindedir.

const ARAC_SECENEKLERI = HAVA_ARACLARI_LISTESI.map(a => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
const EGITIM_SECENEKLERI = EGITIM_TIPLERI.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
const AY_SECENEKLERI =AYLAR.map((ad, i) => `<option value="${String(i + 1).padStart(2, '0')}">${ad}</option>`).join('');

function tarihSayaciHtml(baslangicTarihi, periyotYil, etiket, alan) {
    if (!baslangicTarihi) {
        return `<div class="sayac sayac-bos" data-eylem="tarih-modal" data-alan="${esc(alan)}" data-etiket="${esc(etiket)}" data-tarih=""><strong>${esc(etiket)}</strong><br><span class="uyari">⚠️ TARİH GİRİLMEDİ</span></div>`;
    }
    const hedef = new Date(baslangicTarihi);
    hedef.setFullYear(hedef.getFullYear() + periyotYil);
    const kalanGun = getGunFarki(hedef);
    const renk = kalanGun <= 90 ? RENK_KIRMIZI : '#3498db';
    return `<div class="sayac" data-eylem="tarih-modal" data-alan="${esc(alan)}" data-etiket="${esc(etiket)}" data-tarih="${esc(baslangicTarihi)}" style="--renk:${renk};"><strong>${esc(etiket)}</strong><br><span class="sayac-deger">${esc(kalanGun)} Gün</span><span class="tarih-etiket">Son Tarih: ${esc(formatTRTarih(hedef))}</span></div>`;
}

// Uçuş temaları: GGG (gece görüş gözlüğü) = ay ışığı, GŞ (gündüz) = gün ışığı. Diğer türler (ör. simülatör) sade kalır.
function ucusTemasi(egitimTipi) {
    if (egitimTipi === 'ggg') return { sinif: ' tema-ay', ikon: '<span class="tema-ikon" aria-hidden="true">🌙</span>' };
    if (egitimTipi === 'gş') return { sinif: ' tema-gunes', ikon: '<span class="tema-ikon" aria-hidden="true">☀️</span>' };
    // AU(SİM) ve AU(GŞ): hangi tema olursa olsun sade beyaz satır (gece/gündüz renkleri kullanılmaz)
    if (egitimTipi === 'au(sim)' || egitimTipi === 'au(gş)') return { sinif: ' tema-notr', ikon: '' };
    return { sinif: '', ikon: '' };
}

function ucusSatiriHtml(f) {
    const id = esc(f._id);
    const aciklama = f.gorevAciklamasi || '';
    const kisa = aciklama.length > 40 ? aciklama.substring(0, 40) + '...' : aciklama;
    const tema = ucusTemasi(f.egitimTipi);
    return `
        <tr id="row-${id}" class="ucus-satiri${tema.sinif}" data-eylem="detay" data-id="${id}" data-tarih="${esc(f.tarih)}" data-hava="${esc(f.havaAraciTipi)}" data-egitim="${esc(f.egitimTipi)}" data-sure="${esc(f.sure)}" data-toplu="${f.toplu === true ? '1' : ''}" data-aciklama="${esc(aciklama)}">
            <td class="c-tarih">${esc(f.tarih)}</td>
            <td class="c-arac">${esc(f.havaAraciTipi)}</td>
            <td class="c-egitim">${tema.ikon}${esc(f.egitimTipi)}</td>
            <td class="c-sure">${esc(f.sure)}${f.toplu === true ? '<span class="toplu-etiket" title="Eskiye dönük toplu giriş">toplu</span>' : ''}</td>
            <td class="c-aciklama" title="${esc(aciklama)}">${esc(kisa)}</td>
            <td class="c-islem"><button type="button" class="duz-btn" data-eylem="ucus-duzenle" data-id="${id}" aria-label="Uçuşu düzenle" title="Düzenle"><span aria-hidden="true">✏️</span><span class="b-yazi"> Düzenle</span></button><button type="button" class="sil-btn" data-eylem="ucus-sil" data-id="${id}" aria-label="Uçuşu sil" title="Sil"><span aria-hidden="true">🗑️</span><span class="b-yazi"> Sil</span></button></td>
        </tr>
        <tr id="detay-${id}" class="detay-satiri">
            <td colspan="6">
                <div class="detay-baslik">📋 Tam Görev Açıklaması:</div>
                <div class="detay-kutu">${aciklama ? esc(aciklama) : 'Görev açıklaması girilmemiş.'}</div>
            </td>
        </tr>`;
}

function panelHtmlOlustur(email, flights, kayitliTarihler, yonetici, profil, sablonlar, yenilikGoster, ajanda, duyuru) {
    profil = profil || {};
    const hedefSaat = profil.donemHedefSaat || DONEM_HEDEF_SAAT;
    const sablonListesi = sablonListesiHazirla(sablonlar);
    const toplamUcusSuresi = hesaplaToplamSaat(flights);
    const aktifDonem = hesaplaAktifDonemSaati(flights, hedefSaat);
    const gggDurum = hesaplaGggVeSonUcusDurumu(flights);
    const aracBazliDurum = hesaplaAracaGoreDetayliDurum(flights);
    const uyarilar = hesaplaUyarilar(flights, kayitliTarihler);

    const staticYears = Array.from({ length: 10 }, (_, i) => 2024 + i);
    const bugunTarihStr = new Date().toISOString().split('T')[0];

    const tarihBul = (alanAdi) => {
        const bulma = kayitliTarihler.find(t => t.alan === alanAdi);
        return bulma ? bulma.tarih : null;
    };

    const panelVeri = {
        yenilik: yenilikGoster === true,
        aktifDonem: aktifDonem.yil,
        aracBazli: aracBazliDurum,
        sablonlar: sablonListesi,
        ajanda: ajandaListesiHazirla(ajanda),
        duyuru: (duyuru && duyuru.metin) ? { id: String(duyuru.id), metin: String(duyuru.metin) } : null,
        donemUcuslari: aktifDonem.donemUcuslari.map(f => ({
            tarih: f.tarih,
            havaAraciTipi: f.havaAraciTipi,
            egitimTipi: f.egitimTipi,
            sure: f.sure
        }))
    };

    const icerik = `
        <div class="container">

            <div class="marka">
                <div class="heli-seridi" aria-hidden="true"><i class="mh-duman mh-duman-git" style="--g:0.18s;--o:0.42;--b:3px"></i><i class="mh-duman mh-duman-git" style="--g:0.36s;--o:0.34;--b:3px"></i><i class="mh-duman mh-duman-git" style="--g:0.54s;--o:0.26;--b:4px"></i><i class="mh-duman mh-duman-git" style="--g:0.72s;--o:0.18;--b:4px"></i><i class="mh-duman mh-duman-git" style="--g:0.9s;--o:0.1;--b:5px"></i><span class="mh mh-git"><svg class="mh-svg" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><g fill="currentColor" stroke="currentColor"><rect class="mh-rotor" x="5" y="20" width="90" height="4.6" rx="2.3" stroke="none"/><rect x="46" y="23" width="5.6" height="9" stroke="none"/><path fill-rule="evenodd" stroke="none" d="M14 57C14 45 24 36 40 34L62 34C69 34 73 38 75 44L91 40 91 31 96.5 31 96.5 46 77 54C76 60 71 64 65 64L27 64C19 64 14 62 14 57ZM23 53C23 47 29 42 37 41.5L46 41.5 46 53Z"/><path d="M18.5 77H73M34 64V77M58 64V77" fill="none" stroke-width="3.8" stroke-linecap="round"/></g></svg><i class="mh-isik"></i><span class="mh-fener"></span></span><i class="mh-duman mh-duman-don" style="--g:0.18s;--o:0.42;--b:3px"></i><i class="mh-duman mh-duman-don" style="--g:0.36s;--o:0.34;--b:3px"></i><i class="mh-duman mh-duman-don" style="--g:0.54s;--o:0.26;--b:4px"></i><i class="mh-duman mh-duman-don" style="--g:0.72s;--o:0.18;--b:4px"></i><i class="mh-duman mh-duman-don" style="--g:0.9s;--o:0.1;--b:5px"></i><span class="mh mh-don"><svg class="mh-svg" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><g fill="currentColor" stroke="currentColor"><rect class="mh-rotor" x="5" y="20" width="90" height="4.6" rx="2.3" stroke="none"/><rect x="46" y="23" width="5.6" height="9" stroke="none"/><path fill-rule="evenodd" stroke="none" d="M14 57C14 45 24 36 40 34L62 34C69 34 73 38 75 44L91 40 91 31 96.5 31 96.5 46 77 54C76 60 71 64 65 64L27 64C19 64 14 62 14 57ZM23 53C23 47 29 42 37 41.5L46 41.5 46 53Z"/><path d="M18.5 77H73M34 64V77M58 64V77" fill="none" stroke-width="3.8" stroke-linecap="round"/></g></svg><i class="mh-isik"></i><span class="mh-fener"></span></span></div>
                <span class="marka-ikon" aria-hidden="true"><svg class="marka-svg" viewBox="0 0 100 100" aria-hidden="true" focusable="false"><g fill="currentColor" stroke="currentColor"><rect x="5" y="20" width="90" height="4.6" rx="2.3" stroke="none"/><rect x="46" y="23" width="5.6" height="9" stroke="none"/><path fill-rule="evenodd" stroke="none" d="M14 57C14 45 24 36 40 34L62 34C69 34 73 38 75 44L91 40 91 31 96.5 31 96.5 46 77 54C76 60 71 64 65 64L27 64C19 64 14 62 14 57ZM23 53C23 47 29 42 37 41.5L46 41.5 46 53Z"/><path d="M18.5 77H73M34 64V77M58 64V77" fill="none" stroke-width="3.8" stroke-linecap="round"/></g></svg></span>
                <span class="marka-ad">Uçuş <b>Logbook</b></span>
                <button type="button" class="tema-btn kilavuz-btn" data-eylem="kilavuz-ac" aria-label="Kılavuz: her özelliğin kullanımı" title="Kılavuz"><span aria-hidden="true">❓</span></button>
                <button type="button" class="tema-btn" data-eylem="tema-degistir" aria-label="Tema: koyu / açık / NVG">
                    <span class="tb-koyu" aria-hidden="true">🌙</span><span class="tb-acik" aria-hidden="true">☀️</span><span class="tb-nvg" aria-hidden="true">NVG</span>
                </button>
            </div>

            <div id="duyuruBandi" class="duyuru-bandi" role="status" hidden></div>

            ${uyariBandiHtml(uyarilar)}

            <div class="ust-panel">
                <div class="ozet-kart">
                    <div class="saatler-wrapper">
                        <div>
                            <span class="mini-etiket">TOPLAM SAAT</span>
                            <h2 id="toplamSaatGosterge">${esc(toplamUcusSuresi)}</h2>
                        </div>
                        <div class="donem-alani" data-eylem="donem-modal" title="Dönem Uçuşlarını Görmek İçin Tıkla">
                            <span class="mini-etiket">${esc(aktifDonem.yil)} DÖNEMİ 🔍</span>
                            <h2 id="donemSaatGosterge">${esc(aktifDonem.sure)}<span class="kalan-saat" title="${hedefSaat} saatten kalan">(${esc(aktifDonem.kalan)})</span></h2>
                        </div>
                    </div>
                    <div class="ilerleme-kart">
                        <div class="ilerleme-ust">
                            <span class="ilerleme-hedef">Hedef ${hedefSaat}:00</span>
                            <span class="ilerleme-yuzde">%${esc(aktifDonem.yuzde)}</span>
                        </div>
                        <div class="ilerleme-cubuk" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${esc(aktifDonem.yuzde)}" aria-label="${esc(aktifDonem.yil)} dönemi hedef ilerlemesi"><i style="width:${esc(aktifDonem.yuzde)}%"></i></div>
                        ${aktifDonem.tempo ? `<div class="ilerleme-not">📈 ${esc(aktifDonem.tempo)}</div>` : ''}
                    </div>
                    <div class="ozet-alt">
                        <button type="button" class="profil-btn" data-eylem="profil-modal" title="Profil ve şifre ayarları">👤 ${esc(profil.adSoyad || email)}</button>
                        ${yonetici ? '<a class="cikis-link" href="/admin">Yönetim</a>' : ''}
                        <a class="cikis-link" href="/logout">Çıkış</a>
                    </div>
                </div>

                <div class="sayac-grid">
                    <div class="sayac" data-eylem="sayac-modal" data-tip="ggg" style="--renk:${gggDurum.renkGgg};" title="Tüm Araçların GGG Durumunu Gör">
                        <strong>🌙 GGG Sayaç (60G)</strong><br><span class="sayac-deger">${esc(gggDurum.kalanGgg)}</span>
                        <span class="tarih-etiket">Son Tarih: ${esc(gggDurum.hedefGggStr)}</span>
                    </div>
                    <div class="sayac" data-eylem="sayac-modal" data-tip="sonUcus" style="--renk:${gggDurum.renkSonUcus};" title="Tüm Araçların Son Uçuş Durumunu Gör">
                        <strong>☀️ Son Uçuş (60G)</strong><br><span class="sayac-deger">${esc(gggDurum.kalanSonUcus)}</span>
                        <span class="tarih-etiket">Son Tarih: ${esc(gggDurum.hedefSonUcusStr)}</span>
                    </div>
                    ${tarihSayaciHtml(tarihBul('muayene1Tarih'), 1, '1 Yıllık Muayene', 'muayene1Tarih')}
                    ${tarihSayaciHtml(tarihBul('muayene4Tarih'), 4, '4 Yıllık Muayene', 'muayene4Tarih')}
                    ${tarihSayaciHtml(tarihBul('aletKartTarih'), 1, 'Alet Kart', 'aletKartTarih')}
                    ${tarihSayaciHtml(tarihBul('standTarih'), 1, 'Standardizasyon', 'standTarih')}
                </div>
            </div>

            <div class="akordeon-container ekle-toggle-stil">
                <button type="button" class="akordeon-toggle-btn ekle-toggle-btn" aria-expanded="false" data-eylem="akordeon" data-icerik="ekleIcerikKutusu" data-ok="ekleOkIkon">
                    <span>🚁 Yeni Uçuş Saati Girmek İçin Tıkla</span>
                    <span id="ekleOkIkon">▼</span>
                </button>
                <div id="ekleIcerikKutusu" class="akordeon-icerik">
                    <button type="button" id="sonKopyaBtn" class="kopya-btn" data-eylem="son-kopyala" hidden>
                        <span aria-hidden="true">📋</span>
                        <span><b>Son uçuşu kopyala</b><small id="sonKopyaOzet"></small></span>
                    </button>
                    <div class="sablon-alani">
                        <div class="sablon-baslik">⭐ Şablonlar</div>
                        <div id="sablonListe" class="sablon-liste"></div>
                        <button type="button" class="sablon-kaydet-btn" data-eylem="sablon-kaydet-ac">➕ Formdaki bilgileri şablon olarak kaydet</button>
                    </div>
                    <form id="ucusFormu" class="form-grid">
                        <div><label for="tarih">Tarih:</label><input type="date" id="tarih" value="${esc(bugunTarihStr)}"></div>
                        <div><label for="havaAraciTipi">Hava Aracı Tipi:</label><select id="havaAraciTipi">${ARAC_SECENEKLERI}</select></div>
                        <div><label for="egitimTipi">Eğitim Sınıflandırması:</label><select id="egitimTipi"><option value="" disabled selected>Lütfen Seçiniz</option>${EGITIM_SECENEKLERI}</select></div>
                        <div>
                            <label for="sureAlani">Uçuş Süresi:</label>
                            <button type="button" id="sureAlani" class="sure-alani" data-eylem="sure-modal"><span id="sureAlaniMetin" class="yer-tutucu">Süre seçin</span><span aria-hidden="true">⏱️</span></button>
                            <div id="topluGiris" class="toplu-giris" hidden>
                                <input type="number" id="topluSaat" inputmode="numeric" min="0" max="${TOPLU_SURE_LIMITI_SAAT}" step="1" placeholder="0" aria-label="Toplam saat"><span>saat</span>
                                <input type="number" id="topluDakika" inputmode="numeric" min="0" max="59" step="1" placeholder="0" aria-label="Dakika"><span>dk</span>
                            </div>
                            <label class="toplu-onay"><input type="checkbox" id="topluKutu" data-eylem="toplu-degis" data-onek=""> 24 saati aşan eskiye dönük toplu süre giriyorum</label>
                        </div>
                        <div class="span-2"><label for="gorevAciklamasi">Görev Açıklaması:</label><textarea id="gorevAciklamasi" maxlength="1000"></textarea></div>
                        <button type="button" id="btnUcusEkle" class="btn-ekle span-2" data-eylem="ucus-ekle">🚁 Uçuşu Ekle</button>
                    </form>
                </div>
            </div>

            <div class="arac-cubugu" role="toolbar" aria-label="Araçlar">
                <a href="/harita" target="_blank" rel="noopener" class="arac-btn arac-btn-ikon" aria-label="Harita" title="Harita">🌍</a>
                <button type="button" class="arac-btn" aria-expanded="false" data-eylem="akordeon" data-icerik="filtreIcerikKutusu" data-ok="filtreOkIkon">🔍 Ara</button>
                <button type="button" class="arac-btn" data-eylem="istatistik-ac">📊 İstatistik</button>
                <button type="button" class="arac-btn" data-eylem="takvim-ac">📅 Takvim</button>
                <button type="button" class="arac-btn" data-eylem="ajanda-ozet-ac">🗓️ Ajanda</button>
                <button type="button" class="arac-btn" data-eylem="cop-ac">🗑️ Silinenler</button>
                <button type="button" class="arac-btn" data-eylem="csv-indir">⬇ CSV</button>
                <button type="button" class="arac-btn" data-eylem="pdf-indir">⬇ PDF</button>
                <a href="/kdu.html" target="_blank" rel="noopener" class="arac-btn">📟 KDU</a>
            </div>

            <div class="akordeon-container filtre-kutu">
                <span id="filtreOkIkon" hidden>▼</span>
                <div id="filtreIcerikKutusu" class="akordeon-icerik">
                    <div class="filtre-alan"><label for="filtreYil">📋 Yıl Seçimi (1 Eylül Dönemi):</label><select id="filtreYil"><option value="">Yıl Seçin</option>${staticYears.map(y => `<option value="${y}">${y}</option>`).join('')}</select></div>
                    <div class="filtre-alan"><label for="filtreAy">Ay:</label><select id="filtreAy"><option value="">Ay Seçin</option>${AY_SECENEKLERI}</select></div>
                    <div class="filtre-alan"><label for="filtreHavaAraci">Hava Aracı:</label><select id="filtreHavaAraci"><option value="">Hava Aracı</option>${ARAC_SECENEKLERI}</select></div>
                    <div class="filtre-alan"><label for="filtreUcusTipi">Uçuş Tipi:</label><select id="filtreUcusTipi"><option value="">Uçuş Tipi</option>${EGITIM_SECENEKLERI}</select></div>
                    <div class="filtre-butonlar"><button type="button" class="btn-filtre" data-eylem="filtre-uygula">Uygula</button><button type="button" class="btn-temizle" data-eylem="filtre-temizle">Temizle</button></div>
                    <div id="filtreSaatKutusu" class="filtre-saat-kutusu" hidden>⏱️ Filtrelenen Süre: <span id="filtreliSaatGosterge">00:00</span></div>
                </div>
            </div>

            <div class="akordeon-container liste-baslik-kutu">
                <button type="button" class="akordeon-toggle-btn" aria-expanded="false" data-eylem="akordeon" data-icerik="listeIcerikKutusu" data-ok="listeOkIkon">
                    <span>🚁 Uçuşlarım <small id="listeOzet" class="liste-ozet">${esc(flights.length)} kayıt</small></span>
                    <span id="listeOkIkon">▼</span>
                </button>
            </div>

            <div id="listeIcerikKutusu" class="liste-icerik">
            <div class="tablo-sarmal">
                <table>
                    <thead><tr><th>Tarih</th><th>Hava Aracı</th><th>Eğitim</th><th>Süre</th><th>Görev Açıklaması</th><th>İşlem</th></tr></thead>
                    <tbody id="ucusTabloGovde">
                        ${flights.map(ucusSatiriHtml).join('')}
                    </tbody>
                </table>
                <div id="bosMesaj" class="bos-mesaj" hidden>Kayıt bulunamadı.</div>
            </div>

            <div id="sayfalamaAlani" class="sayfalama-alani"></div>
            </div>

        </div>

        <!-- DÖNEM UÇUŞLARI MODALI -->
        <div id="donemUcuslariModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu genis">
                <h3 class="modal-baslik">📋 ${esc(aktifDonem.yil)} Dönemi Uçuş Listesi</h3>
                <div id="donemUcuslariIcerik" class="modal-liste"></div>
                <button type="button" class="btn-iptal modal-kapat-btn" data-eylem="modal-kapat" data-modal="donemUcuslariModal">Kapat</button>
            </div>
        </div>

        <!-- ARAÇ BAZLI DETAYLI SAYAÇ MODALI -->
        <div id="detayliSayacModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu">
                <h3 id="sayacModalBaslik" class="modal-baslik">🚁 Hava Araçları Durumu</h3>
                <div id="sayacModalIcerik" class="modal-liste"></div>
                <button type="button" class="btn-iptal modal-kapat-btn" data-eylem="modal-kapat" data-modal="detayliSayacModal">Kapat</button>
            </div>
        </div>

        <!-- KILAVUZ -->
        <div id="kilavuzModal" class="modal-arka" role="dialog" aria-modal="true" aria-labelledby="kilavuzBaslik">
            <div class="modal-kutu kilavuz-kutu">
                <h3 class="modal-baslik" id="kilavuzBaslik">📖 Kılavuz</h3>
                <input type="search" id="kvAra" class="kv-ara" placeholder="Ara: geri al, pdf, tema…" autocomplete="off" aria-label="Kılavuzda ara">
                <div class="kv-govde" id="kvGovde">
                    ${KILAVUZ.map(g => `<section class="kv-grup"><h4>${esc(g.baslik)}</h4>${g.maddeler.map(m => `<div class="kv-madde">
                        <button type="button" class="kv-baslik" data-eylem="kilavuz-madde" aria-expanded="false"><span>${esc(m.b)}${m.y ? '<em class="kv-yeni">yeni</em>' : ''}</span><i aria-hidden="true">▾</i></button>
                        <div class="kv-metin" hidden>${esc(m.m).split('\n').map(p => `<p>${p}</p>`).join('')}${m.d ? `<button type="button" class="kv-git" data-eylem="${esc(m.d.e)}">${esc(m.d.t)}</button>` : ''}</div>
                    </div>`).join('')}</section>`).join('')}
                    <div id="kvBos" class="bos-mesaj" hidden>Aramana uyan madde bulunamadı.</div>
                </div>
                <div class="modal-butonlar">
                    <button type="button" class="btn-tamam" data-eylem="modal-kapat" data-modal="kilavuzModal">Kapat</button>
                </div>
            </div>
        </div>

        <!-- YENİLİKLER PENCERESİ -->
        <div id="yenilikModal" class="modal-arka" role="dialog" aria-modal="true" aria-labelledby="yenilikBaslik">
            <div class="modal-kutu yenilik-kutu">
                <h3 class="modal-baslik" id="yenilikBaslik">✨ Yenilikler</h3>
                <p class="yenilik-giris">Logbook'a bugüne kadar eklenenler:</p>
                <div class="yenilik-govde">
                    ${YENILIKLER.map(g => `<h4>${esc(g.baslik)}</h4><ul>${g.maddeler.map(m => `<li>${esc(m)}</li>`).join('')}</ul>`).join('')}
                </div>
                <div class="modal-butonlar">
                    <button type="button" class="btn-tamam" data-eylem="modal-kapat" data-modal="yenilikModal">Anladım</button>
                </div>
            </div>
        </div>

        <!-- PROFİL VE ŞİFRE MODALI -->
        <div id="profilModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu profil-kutu">
                <h3 class="modal-baslik">👤 Profilim</h3>
                <div class="profil-mail">${esc(email)}</div>
                <div class="profil-yardim">
                    <button type="button" class="profil-yardim-btn" data-eylem="kilavuz-ac">📖 Kılavuz</button>
                    <button type="button" class="profil-yardim-btn" data-eylem="yenilik-ac">✨ Yenilikler</button>
                </div>
                <div class="sekme-cubugu" role="tablist">
                    <button type="button" class="sekme aktif" role="tab" data-eylem="profil-sekme" data-sekme="bilgi">Bilgilerim</button>
                    <button type="button" class="sekme" role="tab" data-eylem="profil-sekme" data-sekme="sifre">🔐 Şifre</button>
                </div>
                <div class="profil-govde">
                    <div id="profilBilgi">
                        <label for="profilAd">Ad Soyad</label>
                        <input type="text" id="profilAd" maxlength="60" autocomplete="name" value="${esc(profil.adSoyad || '')}" placeholder="İsteğe bağlı">
                        <div class="duz-grid">
                            <div><label for="profilBoy">Boy (cm)</label><input type="number" id="profilBoy" inputmode="numeric" min="100" max="250" step="1" value="${esc(profil.boy || '')}" placeholder="175"></div>
                            <div><label for="profilKilo">Kilo (kg)</label><input type="number" id="profilKilo" inputmode="decimal" min="30" max="300" step="0.1" value="${esc(profil.kilo || '')}" placeholder="75"></div>
                            <div><label for="profilDogum">Doğum Tarihi</label><input type="date" id="profilDogum" value="${esc(profil.dogumTarihi || '')}"></div>
                            <div class="tam"><label for="profilHedef">Dönem Hedefi (saat)</label><input type="number" id="profilHedef" inputmode="numeric" min="10" max="1000" step="1" value="${esc(profil.donemHedefSaat || '')}" placeholder="${DONEM_HEDEF_SAAT} (varsayılan)"></div>
                            <div><label for="profilKan">Kan Grubu</label><select id="profilKan"><option value="">Seçin</option>${KAN_GRUPLARI.map(k => `<option value="${esc(k)}"${profil.kanGrubu === k ? ' selected' : ''}>${esc(k)}</option>`).join('')}</select></div>
                        </div>
                        <div id="profilHesap" class="profil-hesap" hidden></div>
                        <p class="profil-not">Bu bilgiler yalnızca sana aittir, başka kullanıcılar göremez.</p>
                        <button type="button" class="uygulama-btn" data-eylem="ekle-goster">📲 Uygulamayı ana ekrana ekle</button>
                        <div class="modal-butonlar">
                            <button type="button" class="btn-tamam" data-eylem="profil-kaydet">Kaydet</button>
                            <button type="button" class="btn-iptal" data-eylem="modal-kapat" data-modal="profilModal">Kapat</button>
                        </div>
                    </div>
                    <div id="profilSifre" hidden>
                        <label for="eskiSifre">Mevcut Şifre:</label>
                        <input type="password" id="eskiSifre" placeholder="Mevcut şifreniz" autocomplete="current-password">
                        <label for="yeniSifre1">Yeni Şifre:</label>
                        <input type="password" id="yeniSifre1" placeholder="En az 8 karakter, 1 büyük, 1 rakam" autocomplete="new-password">
                        <label for="yeniSifre2">Yeni Şifre (Tekrar):</label>
                        <input type="password" id="yeniSifre2" placeholder="Yeni şifreyi tekrar girin" autocomplete="new-password">
                        <div class="modal-butonlar">
                            <button type="button" class="btn-tamam" data-eylem="sifre-guncelle">Güncelle</button>
                            <button type="button" class="btn-iptal" data-eylem="modal-kapat" data-modal="profilModal">Kapat</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>

        <!-- TAKVİM MODALI -->
        <div id="takvimModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu genis">
                <h3 class="modal-baslik">📅 Takvim ve Ajanda</h3>
                <div class="tk-ust">
                    <button type="button" class="tk-ok" data-eylem="takvim-onceki" aria-label="Önceki ay">‹</button>
                    <div class="tk-baslik"><b id="tkBaslik"></b><small id="tkOzet"></small></div>
                    <button type="button" class="tk-ok" data-eylem="takvim-sonraki" aria-label="Sonraki ay">›</button>
                </div>
                <div class="tk-icerik">
                    <div id="tkGrid" class="tk-grid"></div>
                    <div id="tkGun" class="tk-gun"></div>
                </div>
                <div class="modal-butonlar">
                    <button type="button" class="btn-filtre" data-eylem="takvim-bugun">Bugün</button>
                    <button type="button" class="btn-iptal" data-eylem="modal-kapat" data-modal="takvimModal">Kapat</button>
                </div>
            </div>
        </div>

        <!-- AJANDA ÖZETİ MODALI (ay ay) -->
        <div id="ajandaOzetModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu genis">
                <h3 class="modal-baslik">🗓️ Ajanda</h3>
                <div id="ajOzetIcerik" class="modal-liste"></div>
                <button type="button" class="btn-iptal modal-kapat-btn" data-eylem="modal-kapat" data-modal="ajandaOzetModal">Kapat</button>
            </div>
        </div>

        <!-- AJANDA KAYDI MODALI -->
        <div id="ajandaModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu kucuk">
                <h3 class="modal-baslik" id="ajBaslik">🗓️ Ajanda Kaydı</h3>
                <div class="aj-turler" id="ajTurler" role="group" aria-label="Kayıt türü">
                    <button type="button" class="aj-tur" data-eylem="ajanda-tur" data-tur="kurtarma">🚑 Kurtarma</button>
                    <button type="button" class="aj-tur" data-eylem="ajanda-tur" data-tur="nobet">🛡️ Nöb. Amir</button>
                    <button type="button" class="aj-tur" data-eylem="ajanda-tur" data-tur="yangin">🔥 Yangın</button>
                    <button type="button" class="aj-tur" data-eylem="ajanda-tur" data-tur="izin">🏖️ İzin</button>
                    <button type="button" class="aj-tur" data-eylem="ajanda-tur" data-tur="diger">📌 Diğer</button>
                </div>
                <div class="aj-tarihler">
                    <div><label for="ajBas">Başlangıç</label><input type="date" id="ajBas"><small class="aj-gun" id="ajBasGun"></small></div>
                    <div><label for="ajBit">Bitiş</label><input type="date" id="ajBit"><small class="aj-gun" id="ajBitGun"></small></div>
                </div>
                <label for="ajNot">Not (isteğe bağlı)</label>
                <input type="text" id="ajNot" maxlength="100" autocomplete="off" placeholder="Örn. 1. vardiya">
                <div class="modal-butonlar">
                    <button type="button" class="btn-tamam" data-eylem="ajanda-kaydet">Kaydet</button>
                    <button type="button" class="btn-iptal" data-eylem="modal-kapat" data-modal="ajandaModal">İptal</button>
                </div>
                <button type="button" class="btn-tehlike aj-sil" id="ajSil" data-eylem="ajanda-sil-modal" hidden>🗑️ Bu kaydı sil</button>
            </div>
        </div>

        <!-- ÇÖP KUTUSU MODALI -->
        <div id="copModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu genis">
                <h3 class="modal-baslik">🗑️ Silinen Uçuşlar</h3>
                <p class="cop-not">Silinen uçuşlar ${SILINEN_SAKLAMA_GUN} gün boyunca burada saklanır, sonra kalıcı olarak silinir.</p>
                <div id="copIcerik" class="modal-liste"></div>
                <button type="button" class="btn-iptal modal-kapat-btn" data-eylem="modal-kapat" data-modal="copModal">Kapat</button>
            </div>
        </div>

        <!-- ŞABLON KAYDETME MODALI -->
        <div id="sablonModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu kucuk">
                <h3 class="modal-baslik">⭐ Şablon Olarak Kaydet</h3>
                <div id="sablonOnizleme" class="modal-mevcut-tarih"></div>
                <label for="sablonAd">Şablon adı</label>
                <input type="text" id="sablonAd" maxlength="30" autocomplete="off">
                <div class="modal-butonlar">
                    <button type="button" class="btn-tamam" data-eylem="sablon-kaydet">Kaydet</button>
                    <button type="button" class="btn-iptal" data-eylem="modal-kapat" data-modal="sablonModal">İptal</button>
                </div>
            </div>
        </div>

        <!-- UÇUŞ DÜZENLEME MODALI -->
        <div id="duzenleModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu">
                <h3 class="modal-baslik">✏️ Uçuşu Düzenle</h3>
                <input type="hidden" id="duzId">
                <div class="duz-grid">
                    <div><label for="duzTarih">Tarih</label><input type="date" id="duzTarih"></div>
                    <div><label for="duzArac">Hava Aracı</label><select id="duzArac">${ARAC_SECENEKLERI}</select></div>
                    <div><label for="duzEgitim">Eğitim</label><select id="duzEgitim">${EGITIM_SECENEKLERI}</select></div>
                    <div><label for="duzSureAlani">Süre</label>
                        <button type="button" id="duzSureAlani" class="sure-alani" data-eylem="sure-modal" data-hedef="duzSureAlani" data-metin="duzSureMetin"><span id="duzSureMetin" class="yer-tutucu">Süre seçin</span><span aria-hidden="true">⏱️</span></button>
                        <div id="duzTopluGiris" class="toplu-giris" hidden>
                            <input type="number" id="duzTopluSaat" inputmode="numeric" min="0" max="${TOPLU_SURE_LIMITI_SAAT}" step="1" placeholder="0" aria-label="Toplam saat"><span>saat</span>
                            <input type="number" id="duzTopluDakika" inputmode="numeric" min="0" max="59" step="1" placeholder="0" aria-label="Dakika"><span>dk</span>
                        </div>
                        <label class="toplu-onay"><input type="checkbox" id="duzTopluKutu" data-eylem="toplu-degis" data-onek="duz"> 24 saati aşan toplu süre</label>
                    </div>
                </div>
                <label for="duzAciklama">Görev Açıklaması</label>
                <textarea id="duzAciklama" maxlength="1000"></textarea>
                <div class="modal-butonlar">
                    <button type="button" class="btn-tamam" data-eylem="duzenle-kaydet">Kaydet</button>
                    <button type="button" class="btn-iptal" data-eylem="modal-kapat" data-modal="duzenleModal">İptal</button>
                </div>
            </div>
        </div>

        <!-- İSTATİSTİK MODALI -->
        <div id="istatistikModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu genis">
                <h3 class="modal-baslik">📊 İstatistikler</h3>
                <div id="istatistikIcerik" class="modal-liste"></div>
                <button type="button" class="btn-iptal modal-kapat-btn" data-eylem="modal-kapat" data-modal="istatistikModal">Kapat</button>
            </div>
        </div>

        <!-- YAZDIRMA (PDF) ALANI: yalnızca yazdırırken görünür -->
        <div id="yazdirAlani" class="yazdir-alani"></div>

        <!-- UÇUŞ SÜRESİ SEÇİCİ MODALI -->
        <div id="sureModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu kucuk">
                <h3 class="modal-baslik">⏱️ Uçuş Süresi</h3>
                <div class="sure-tekerlek">
                    <div class="tekerlek-band"></div>
                    <div class="tekerlek-kolon"><div class="tekerlek" id="sureSaat" data-max="23" tabindex="0" role="listbox" aria-label="Saat"></div><span class="tekerlek-birim">saat</span></div>
                    <div class="tekerlek-kolon"><div class="tekerlek" id="sureDakika" data-max="59" tabindex="0" role="listbox" aria-label="Dakika"></div><span class="tekerlek-birim">dk</span></div>
                </div>
                <div class="modal-butonlar">
                    <button type="button" class="btn-tamam" data-eylem="sure-tamam">Tamam</button>
                    <button type="button" class="btn-iptal" data-eylem="modal-kapat" data-modal="sureModal">İptal</button>
                </div>
            </div>
        </div>

        <!-- TARİH MODALI -->
        <div id="tarihModal" class="modal-arka" role="dialog" aria-modal="true">
            <div class="modal-kutu kucuk">
                <h3 id="modalBaslik" class="modal-baslik">Tarih Girin</h3>
                <div class="modal-mevcut-tarih">Mevcut Kayıtlı Tarih: <span id="modalMevcutTarihText">-</span></div>
                <input type="hidden" id="hedefAlan">
                <button type="button" class="btn-tamam yenilendi-btn" id="yenilendiBtn" data-eylem="yenilendi">✅ Bugün yenilendi</button>
                <div class="modal-ayrac"><span>veya tarihi kendin seç</span></div>
                <input type="date" id="yeniKategoriTarih">
                <div class="modal-butonlar">
                    <button type="button" class="btn-tamam" data-eylem="tarih-kaydet">Kaydet</button>
                    <button type="button" class="btn-iptal" data-eylem="modal-kapat" data-modal="tarihModal">İptal</button>
                </div>
            </div>
        </div>
    `;

    return `<!doctype html>
<html lang="tr">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <meta name="theme-color" content="#0b1220">
    <meta name="mobile-web-app-capable" content="yes">
    <meta name="apple-mobile-web-app-capable" content="yes">
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
    <meta name="apple-mobile-web-app-title" content="Logbook">
    <link rel="manifest" href="/manifest.webmanifest">
    <link rel="apple-touch-icon" href="/apple-touch-icon.png">
    <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
    <title>Uçuş Takip Paneli</title>
    <script>try{var t=localStorage.getItem('logbookTema');if(t==='acik'||t==='nvg')document.documentElement.setAttribute('data-tema',t);}catch(e){}</script>
    <link rel="stylesheet" href="/panel.css">
</head>
<body>
    <div class="yildizlar" aria-hidden="true"></div>
    <div id="toastAlani" class="toast-alani" aria-live="polite"></div>

    <div id="uygulama">${icerik}</div>

    <!-- ONAY PENCERESİ (alert/confirm yerine) -->
    <div id="onayModal" class="modal-arka" role="dialog" aria-modal="true">
        <div class="modal-kutu kucuk">
            <h3 id="onayMetin" class="modal-baslik"></h3>
            <div class="modal-butonlar">
                <button type="button" id="onayEvet" class="btn-tamam">Evet</button>
                <button type="button" id="onayHayir" class="btn-iptal">Vazgeç</button>
            </div>
        </div>
    </div>

    <script type="application/json" id="panelVeri">${jsonGuvenli(panelVeri)}</script>
    <script src="/panel.js"></script>
</body>
</html>`;
}


// --- GİRİŞ / KAYIT YARDIMCILARI ---

const EPOSTA_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Kullanıcı bulunamasa da bcrypt çalıştırılır; yanıt süresinden hesabın var olup olmadığı anlaşılmasın
const SAHTE_HASH = bcrypt.hashSync('sahte-sifre-123A', 10);

function sifreKuraliUygun(sifre) {
    return sifre.length >= 8 && /[A-Z]/.test(sifre) && /[0-9]/.test(sifre);
}

// Basit bellek içi deneme sınırı. Sunucu yeniden başlarsa sayaçlar sıfırlanır.
function denemeSiniri(limit, pencereMs) {
    const kayitlar = new Map();
    setInterval(() => {
        const simdi = Date.now();
        for (const [k, v] of kayitlar) {
            if (simdi - v.ilk > pencereMs) kayitlar.delete(k);
        }
    }, 5 * 60 * 1000).unref();

    return {
        // Engelliyse kalan dakikayı, değilse 0 döner
        engelli(anahtar) {
            const k = kayitlar.get(anahtar);
            if (!k) return 0;
            const kalanMs = k.ilk + pencereMs - Date.now();
            if (kalanMs <= 0) { kayitlar.delete(anahtar); return 0; }
            return k.sayi >= limit ? Math.ceil(kalanMs / 60000) : 0;
        },
        hata(anahtar) {
            const simdi = Date.now();
            const k = kayitlar.get(anahtar);
            if (!k || simdi - k.ilk > pencereMs) kayitlar.set(anahtar, { sayi: 1, ilk: simdi });
            else k.sayi++;
        },
        temizle(anahtar) { kayitlar.delete(anahtar); }
    };
}

const girisSiniriHesap = denemeSiniri(5, 15 * 60 * 1000);   // aynı IP + aynı e-posta: 15 dakikada 5 hatalı deneme
const girisSiniriIp = denemeSiniri(50, 15 * 60 * 1000);     // aynı IP: 15 dakikada 50 hatalı deneme
const kayitSiniriIp = denemeSiniri(10, 60 * 60 * 1000);     // aynı IP: saatte 10 kayıt denemesi

// Mesaj giriş sayfasında gösterilir. Metin sunucudan değil, istemcideki sabit listeden gelir.
function girisSayfasinaDon(res, anahtar, kod, sekme, dakika) {
    let url = `/?${anahtar}=${encodeURIComponent(kod)}&sekme=${sekme}`;
    if (dakika) url += `&dk=${dakika}`;
    return res.redirect(url);
}


// --- ROTALAR ---

// Giriş sonrası ana ekran: Logbook / Harita / KDU seçimi
app.get(['/ana', '/ana/'], async (req, res) => {
    const email = oturumEmailOku(req);
    if (!email) return res.redirect('/');
    if (!(await hesapAktifMi(email))) { oturumCerezSil(req, res); return res.redirect('/'); } // yönlendirme döngüsü olmasın diye çerez silinir
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'public', 'ana', 'index.html'));
});

app.get('/', (req, res) => {
    // Geçerli oturum varsa giriş formu yerine ana ekran açılır
    if (oturumEmailOku(req)) return res.redirect('/ana');
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Sayfa yenilendiğinde (GET /login) gecerli oturum varsa paneli tekrar göster
app.get('/login', (req, res) => {
    const oturum = oturumOku(req);
    if (!oturum) return res.redirect('/');
    req.oturumEmail = oturum.email;
    req.oturumKalici = oturum.kalici;
    return loginHandler(req, res);
});

app.get('/register', (req, res) => {
    res.redirect('/');
});

app.get('/logout', (req, res) => {
    oturumCerezSil(req, res);
    res.redirect('/');
});

const loginHandler = async (req, res) => {
    const cerezle = !!req.oturumEmail;
    const govde = req.body || {};
    const email = String(cerezle ? req.oturumEmail : (metinMi(govde.email) ? govde.email : '')).trim().toLowerCase();
    const password = metinMi(govde.password) ? govde.password : '';
    const hesapAnahtar = `${req.ip}|${email}`;
    // Çerezle gelen istekte seçim korunur; formdan gelen girişte "Beni hatırla" kutusuna bakılır
    const kalici = cerezle ? req.oturumKalici !== false : (govde.hatirla === 'on' || govde.hatirla === '1');

    if (!cerezle) {
        if (!email || !password) return girisSayfasinaDon(res, 'hata', 'eksik', 'login');
        const bekle = girisSiniriHesap.engelli(hesapAnahtar) || girisSiniriIp.engelli(req.ip);
        if (bekle) return girisSayfasinaDon(res, 'hata', 'cok-deneme', 'login', bekle);
    }

    const basarisiz = () => {
        girisSiniriHesap.hata(hesapAnahtar);
        girisSiniriIp.hata(req.ip);
        // Hesap var mı yok mu belli olmasın diye iki durumda da aynı mesaj gösterilir
        return girisSayfasinaDon(res, 'hata', 'giris', 'login');
    };

    try {
        const user = await User.findOne({ email });
        if (!user) {
            if (cerezle) {
                oturumCerezSil(req, res);
                return res.redirect('/');
            }
            await bcrypt.compare(password, SAHTE_HASH);
            return basarisiz();
        }

        let isMatch = false;
        if (cerezle) {
            isMatch = true; // gecerli imzalı oturum çerezi
        } else {
            isMatch = await bcrypt.compare(password, user.password || '');
            if (!isMatch && user.password && password === user.password) {
                // Eski, şifrelenmemiş kayıt: doğru girildiyse hemen şifrelenmiş haline çevrilir
                isMatch = true;
                user.password = await bcrypt.hash(password, 10);
                await user.save();
            }
        }

        if (!isMatch) return basarisiz();
        if (user.askida) {
            // Şifre doğru girildiği için hesabın var olduğu zaten biliniyor; askı bilgisi verilir
            oturumCerezSil(req, res);
            return girisSayfasinaDon(res, 'hata', 'askida', 'login');
        }
        if (user.onayBekliyor) {
            // Şifre doğru: kullanıcıya hesabının onay beklediği söylenir (şifresi yanlış olana hesabın varlığı belli edilmez)
            oturumCerezSil(req, res);
            return girisSayfasinaDon(res, 'hata', 'onay-bekliyor', 'login');
        }
        if (!cerezle) girisSiniriHesap.temizle(hesapAnahtar);
        // Son giriş zamanı: şifreyle girişte her seferinde, çerezle açılışta en fazla saatte bir yazılır
        try {
            const simdi = Date.now();
            if (!cerezle || !user.sonGiris || simdi - new Date(user.sonGiris).getTime() > 3600 * 1000) {
                await User.updateOne({ email }, { $set: { sonGiris: new Date(simdi) } });
            }
        } catch (e) {
            console.error('Son giriş yazılamadı:', e);
        }

        oturumCerezYaz(req, res, email, kalici);
        // Formla yeni giriş: önce ana ekran. Logbook kartı /login adresini çerezle açar (panel değişmeden gelir).
        if (!cerezle) return res.redirect(303, '/ana');

        const flights = await Flight.find({ userEmail: email }).sort({ tarih: -1 });
        const kayitliTarihler = await ReportDate.find({ userEmail: email });
        const ajanda = await Ajanda.find({ userEmail: email });
        const duyuru = await aktifDuyuruGetir();

        res.set('Cache-Control', 'no-store');
        res.send(panelHtmlOlustur(email, flights, kayitliTarihler, adminMi(email), user.profil, user.sablonlar, (user.gorulenSurum || 0) < YENILIK_SURUMU, ajanda, duyuru));
    } catch (error) {
        console.error(error);
        if (cerezle) return res.status(500).send("Sunucu hatası.");
        return girisSayfasinaDon(res, 'hata', 'sunucu', 'login');
    }
};

app.post('/login', loginHandler);

app.post('/register', async (req, res) => {
    const govde = req.body || {};
    const email = metinMi(govde.email) ? govde.email.trim().toLowerCase() : '';
    const password = metinMi(govde.password) ? govde.password : '';

    const bekle = kayitSiniriIp.engelli(req.ip);
    if (bekle) return girisSayfasinaDon(res, 'hata', 'cok-deneme', 'register', bekle);
    kayitSiniriIp.hata(req.ip);

    if (!email || !password) return girisSayfasinaDon(res, 'hata', 'eksik', 'register');
    if (email.length > 254 || !EPOSTA_REGEX.test(email)) return girisSayfasinaDon(res, 'hata', 'eposta', 'register');
    if (metinMi(govde.password2) && govde.password2 !== password) return girisSayfasinaDon(res, 'hata', 'eslesme', 'register');
    if (!sifreKuraliUygun(password)) return girisSayfasinaDon(res, 'hata', 'kural', 'register');

    try {
        const existingUser = await User.findOne({ email });
        if (existingUser) return girisSayfasinaDon(res, 'hata', 'var', 'register');

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        // Yönetici hesapları kilitli kalmasın diye onaysız açılır; diğer herkes yönetici onayını bekler
        const onayGerek = !adminMi(email);
        const newUser = new User({ email, password: hashedPassword, gorulenSurum: YENILIK_SURUMU, onayBekliyor: onayGerek });
        await newUser.save();

        return girisSayfasinaDon(res, 'basari', onayGerek ? 'kayit-onay' : 'kayit', 'login');
    } catch (error) {
        console.error(error);
        return girisSayfasinaDon(res, 'hata', 'sunucu', 'register');
    }
});


// Profil formunu doğrular. Tüm alanlar isteğe bağlıdır; boş bırakılan alan silinir.
function profilDogrula(g) {
    g = g || {};
    const sayiOku = (v) => {
        if (v === undefined || v === null || v === '') return { bos: true };
        const n = Number(String(v).trim().replace(',', '.'));
        return Number.isFinite(n) ? { n } : { hata: true };
    };

    const adSoyad = metinMi(g.adSoyad) ? g.adSoyad.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    if (adSoyad.length > 60) return { hata: 'Ad soyad en fazla 60 karakter olabilir.' };

    const boy = sayiOku(g.boy);
    if (boy.hata || (!boy.bos && (boy.n < 100 || boy.n > 250))) return { hata: 'Boy 100 ile 250 cm arasında olmalıdır.' };

    const kilo = sayiOku(g.kilo);
    if (kilo.hata || (!kilo.bos && (kilo.n < 30 || kilo.n > 300))) return { hata: 'Kilo 30 ile 300 kg arasında olmalıdır.' };

    let dogumTarihi = '';
    if (g.dogumTarihi !== undefined && g.dogumTarihi !== null && g.dogumTarihi !== '') {
        const bugun = new Date().toISOString().slice(0, 10);
        if (!metinMi(g.dogumTarihi) || !/^\d{4}-\d{2}-\d{2}$/.test(g.dogumTarihi) || !gercekTarih(g.dogumTarihi)
            || g.dogumTarihi < '1930-01-01' || g.dogumTarihi > bugun) {
            return { hata: 'Geçerli bir doğum tarihi girin.' };
        }
        dogumTarihi = g.dogumTarihi;
    }

    const hedef = sayiOku(g.donemHedefSaat);
    if (hedef.hata || (!hedef.bos && (hedef.n < 10 || hedef.n > 1000))) return { hata: 'Dönem hedefi 10 ile 1000 saat arasında olmalıdır.' };

    const kanGrubu = metinMi(g.kanGrubu) ? g.kanGrubu : '';
    if (kanGrubu && !KAN_GRUPLARI.includes(kanGrubu)) return { hata: 'Geçersiz kan grubu.' };

    return {
        veri: {
            adSoyad,
            boy: boy.bos ? null : Math.round(boy.n),
            kilo: kilo.bos ? null : Math.round(kilo.n * 10) / 10,
            dogumTarihi,
            kanGrubu,
            donemHedefSaat: hedef.bos ? null : Math.round(hedef.n)
        }
    };
}


// --- API (hepsi oturum çerezi gerektirir) ---

app.post('/api/update-profile', oturumGerekli, async (req, res) => {
    const d = profilDogrula(req.body);
    if (d.hata) return res.json({ success: false, message: d.hata });
    try {
        const sonuc = await User.findOneAndUpdate({ email: req.oturumEmail }, { $set: { profil: d.veri } });
        if (!sonuc) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });
        res.json({ success: true });
    } catch (e) { res.json({ success: false }); }
});

app.post('/api/update-password', oturumGerekli, async (req, res) => {
    const { eskiSifre, yeniSifre } = req.body || {};
    if (!metinMi(eskiSifre) || !metinMi(yeniSifre)) {
        return res.json({ success: false, message: "Geçersiz istek." });
    }
    if (yeniSifre.length < 8 || !/[A-Z]/.test(yeniSifre) || !/[0-9]/.test(yeniSifre)) {
        return res.json({ success: false, message: "Yeni şifre en az 8 karakter, 1 büyük harf ve 1 rakam içermelidir." });
    }

    try {
        const user = await User.findOne({ email: req.oturumEmail });
        if(!user) {
            return res.json({ success: false, message: "Kullanıcı bulunamadı." });
        }

        let isMatch = await bcrypt.compare(eskiSifre, user.password);
        if (!isMatch && eskiSifre === user.password) isMatch = true;

        if(!isMatch) {
            return res.json({ success: false, message: "Mevcut şifreniz yanlış." });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(yeniSifre, salt);

        user.password = hashedPassword;
        await user.save();

        res.json({ success: true });
    } catch (error) {
        res.json({ success: false, message: "Sunucu hatası." });
    }
});

app.post('/api/update-user-date', oturumGerekli, async (req, res) => {
    const { alan, tarih } = req.body || {};
    // Boş tarih: kayıt temizlenir ("Yenilendi" işleminin geri alınması, önceden tarih girilmemişse)
    if (IZINLI_TARIH_ALANLARI.includes(alan) && tarih === '') {
        try {
            await ReportDate.deleteMany({ userEmail: req.oturumEmail, alan: alan });
            return res.json({ success: true });
        } catch (error) { return res.json({ success: false }); }
    }
    if (!IZINLI_TARIH_ALANLARI.includes(alan) || !metinMi(tarih) || !/^\d{4}-\d{2}-\d{2}$/.test(tarih) || !gercekTarih(tarih)) {
        return res.json({ success: false, message: "Geçersiz tarih." });
    }
    try {
        await ReportDate.findOneAndUpdate(
            { userEmail: req.oturumEmail, alan: alan },
            { tarih: tarih },
            { upsert: true, new: true }
        );
        res.json({ success: true });
    } catch (error) {
        res.json({ success: false });
    }
});

app.delete('/api/delete-flight', oturumGerekli, async (req, res) => {
    const { id } = req.body || {};
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) {
        return res.json({ success: false, message: "Geçersiz kayıt." });
    }
    try {
        // Sadece oturumdaki kullanıcının kendi kaydı silinebilir.
        // Önce çöp kutusuna kopyalanır, sonra asıl kayıt silinir (hata olursa veri kaybolmaz).
        const ucus = await Flight.findOne({ _id: id, userEmail: req.oturumEmail });
        if (!ucus) return res.json({ success: true });
        const cop = await new DeletedFlight({
            userEmail: req.oturumEmail,
            tarih: ucus.tarih,
            havaAraciTipi: ucus.havaAraciTipi,
            egitimTipi: ucus.egitimTipi,
            sure: ucus.sure,
            gorevAciklamasi: ucus.gorevAciklamasi,
            toplu: ucus.toplu === true
        }).save();
        await Flight.deleteOne({ _id: id, userEmail: req.oturumEmail });
        res.json({ success: true, cop: String(cop._id) });
    } catch (e) { res.json({ success: false }); }
});

// --- ÇÖP KUTUSU ---

app.get('/api/trash', oturumGerekli, async (req, res) => {
    try {
        const liste = await DeletedFlight.find({ userEmail: req.oturumEmail }).sort({ silinmeTarihi: -1 }).limit(200).lean();
        res.set('Cache-Control', 'no-store');
        res.json({
            success: true,
            gun: SILINEN_SAKLAMA_GUN,
            liste: liste.map(f => ({
                id: String(f._id),
                tarih: f.tarih,
                havaAraciTipi: f.havaAraciTipi,
                egitimTipi: f.egitimTipi,
                sure: f.sure,
                toplu: f.toplu === true,
                gorevAciklamasi: f.gorevAciklamasi || '',
                silinme: f.silinmeTarihi ? new Date(f.silinmeTarihi).toISOString() : null
            }))
        });
    } catch (e) { res.json({ success: false, message: 'Silinenler alınamadı.' }); }
});

app.post('/api/restore-flight', oturumGerekli, async (req, res) => {
    const { id } = req.body || {};
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) return res.json({ success: false, message: 'Geçersiz kayıt.' });
    try {
        const cop = await DeletedFlight.findOne({ _id: id, userEmail: req.oturumEmail });
        if (!cop) return res.json({ success: false, message: 'Kayıt bulunamadı (süresi dolmuş olabilir).' });
        await new Flight({
            userEmail: req.oturumEmail,
            tarih: cop.tarih,
            havaAraciTipi: cop.havaAraciTipi,
            egitimTipi: cop.egitimTipi,
            sure: cop.sure,
            gorevAciklamasi: cop.gorevAciklamasi,
            toplu: cop.toplu === true
        }).save();
        await DeletedFlight.deleteOne({ _id: id, userEmail: req.oturumEmail });
        res.json({ success: true });
    } catch (e) { res.json({ success: false }); }
});

app.post('/api/purge-flight', oturumGerekli, async (req, res) => {
    const { id } = req.body || {};
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) return res.json({ success: false, message: 'Geçersiz kayıt.' });
    try {
        await DeletedFlight.deleteOne({ _id: id, userEmail: req.oturumEmail });
        res.json({ success: true });
    } catch (e) { res.json({ success: false }); }
});

// --- UÇUŞ ŞABLONLARI ---

const SABLON_LIMITI = 10;

app.post('/api/yenilik-goruldu', oturumGerekli, async (req, res) => {
    try {
        await User.updateOne({ email: req.oturumEmail }, { $set: { gorulenSurum: YENILIK_SURUMU } });
        res.json({ success: true });
    } catch (e) { res.json({ success: false }); }
});

// --- AJANDA (kurtarma, nöbetçi amir, yangın, izin, diğer) ---

function ajandaGovdesiniDogrula(g) {
    g = g || {};
    const tarihTamam = (t) => metinMi(t) && /^\d{4}-\d{2}-\d{2}$/.test(t) && !!gercekTarih(t);
    if (!metinMi(g.tur) || !AJANDA_TURLERI.includes(g.tur)) return { hata: 'Geçersiz kayıt türü.' };
    if (!tarihTamam(g.baslangic)) return { hata: 'Geçersiz başlangıç tarihi.' };
    const bitis = (g.bitis === undefined || g.bitis === null || g.bitis === '') ? g.baslangic : g.bitis;
    if (!tarihTamam(bitis)) return { hata: 'Geçersiz bitiş tarihi.' };
    if (bitis < g.baslangic) return { hata: 'Bitiş tarihi başlangıçtan önce olamaz.' };
    const gun = Math.round((new Date(bitis) - new Date(g.baslangic)) / 86400000) + 1;
    if (gun > 366) return { hata: 'Bir kayıt en fazla 366 gün sürebilir.' };
    let not = '';
    if (g.not !== undefined && g.not !== null) {
        if (!metinMi(g.not)) return { hata: 'Geçersiz not.' };
        not = g.not.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
        if (not.length > 100) return { hata: 'Not en fazla 100 karakter olabilir.' };
    }
    return { veri: { tur: g.tur, baslangic: g.baslangic, bitis, not } };
}

async function ajandaYanit(res, email) {
    const liste = await Ajanda.find({ userEmail: email });
    res.json({ success: true, ajanda: ajandaListesiHazirla(liste) });
}

app.post('/api/ajanda-ekle', oturumGerekli, async (req, res) => {
    const d = ajandaGovdesiniDogrula(req.body);
    if (d.hata) return res.json({ success: false, message: d.hata });
    try {
        const adet = await Ajanda.countDocuments({ userEmail: req.oturumEmail });
        if (adet >= AJANDA_LIMITI) return res.json({ success: false, message: `En fazla ${AJANDA_LIMITI} ajanda kaydı tutulabilir. Eski kayıtları silin.` });
        await new Ajanda({ userEmail: req.oturumEmail, ...d.veri }).save();
        await ajandaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false }); }
});

app.post('/api/ajanda-guncelle', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    if (!metinMi(g.id) || !mongoose.isValidObjectId(g.id)) return res.json({ success: false, message: 'Geçersiz kayıt.' });
    const d = ajandaGovdesiniDogrula(g);
    if (d.hata) return res.json({ success: false, message: d.hata });
    try {
        // Yalnızca oturumdaki kullanıcının kendi kaydı değiştirilebilir
        const sonuc = await Ajanda.updateOne({ _id: g.id, userEmail: req.oturumEmail }, { $set: d.veri });
        const eslesen = (sonuc && (sonuc.matchedCount !== undefined ? sonuc.matchedCount : sonuc.n)) || 0;
        if (!eslesen) return res.json({ success: false, message: 'Kayıt bulunamadı.' });
        await ajandaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false }); }
});

app.delete('/api/ajanda-sil', oturumGerekli, async (req, res) => {
    const { id } = req.body || {};
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) return res.json({ success: false, message: 'Geçersiz kayıt.' });
    try {
        await Ajanda.deleteOne({ _id: id, userEmail: req.oturumEmail });
        await ajandaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false }); }
});

// Harita noktaları: her kullanıcı yalnızca kendi noktalarını görür, ekler, düzenler ve siler
const HARITA_NOKTA_LIMITI = 2000;
const HARITA_RENKLERI = ['kirmizi', 'turuncu', 'sari', 'lime', 'yesil', 'haki', 'turkuaz', 'mavi', 'lacivert', 'mor', 'pembe', 'bordo', 'kahverengi', 'gri', 'siyah', 'beyaz'];
const HARITA_SEKILLERI = ['damla', 'daire', 'kare', 'ucgen', 'elmas', 'yildiz', 'arti', 'altigen', 'halka', 'hedef', 'capraz', 'ok', 'bayrak', 'ucak', 'dag', 'heliport', 'gemi', 'anten', 'kale', 'cadir', 'ev', 'tehlike', 'su', 'radar', 'dost'];
function haritaSayi(v, en, cok, varsayilan) {
    const n = Number(v);
    if (v === '' || v === null || v === undefined || !Number.isFinite(n)) return varsayilan;
    return Math.min(cok, Math.max(en, Math.round(n * 10) / 10));
}
const HaritaNoktaSchema = new mongoose.Schema({
    userEmail: String,
    ad: String,
    not: String,
    grup: String,
    renk: String,
    sekil: String,
    boyut: Number,
    yazi: Number,
    lat: Number,
    lon: Number,
    olusturma: { type: Date, default: Date.now }
});
HaritaNoktaSchema.index({ userEmail: 1, olusturma: -1 });
const HaritaNokta = mongoose.model('HaritaNokta', HaritaNoktaSchema, 'harita_noktalar');

function haritaMetniTemizle(v, enFazla, satirSonuIzinli) {
    if (!metinMi(v)) return '';
    const desen = satirSonuIzinli ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g;
    return v.replace(desen, ' ').trim().substring(0, enFazla);
}

function haritaNoktaDogrula(g) {
    g = g || {};
    const lat = Number(g.lat), lon = Number(g.lon);
    if (g.lat === '' || g.lat === null || !Number.isFinite(lat) || lat < -90 || lat > 90) return { hata: 'Enlem -90 ile 90 arasında olmalı.' };
    if (g.lon === '' || g.lon === null || !Number.isFinite(lon) || lon < -180 || lon > 180) return { hata: 'Boylam -180 ile 180 arasında olmalı.' };
    const ad = haritaMetniTemizle(g.ad, 60, false);
    if (!ad) return { hata: 'Nokta adı gerekli.' };
    const renk = HARITA_RENKLERI.includes(g.renk) ? g.renk : 'kirmizi';
    const sekil = HARITA_SEKILLERI.includes(g.sekil) ? g.sekil : 'damla';
    const boyut = haritaSayi(g.boyut, 0.5, 3, 1);
    const yazi = haritaSayi(g.yazi, 8, 28, 13);
    return { veri: { ad, not: haritaMetniTemizle(g.not, 500, true), grup: haritaMetniTemizle(g.grup, 40, false), renk, sekil, boyut, yazi, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 } };
}

async function haritaYanit(res, email) {
    const liste = await HaritaNokta.find({ userEmail: email }).sort({ olusturma: -1 }).lean();
    res.json({
        success: true,
        noktalar: liste.map(n => ({ id: String(n._id), ad: n.ad, not: n.not || '', grup: n.grup || '', renk: n.renk || 'kirmizi', sekil: n.sekil || 'damla', boyut: n.boyut || 1, yazi: n.yazi || 13, lat: n.lat, lon: n.lon }))
    });
}

app.get('/api/harita-noktalar', oturumGerekli, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { await haritaYanit(res, req.oturumEmail); } catch (e) { res.json({ success: false, message: 'Noktalar yüklenemedi.' }); }
});

app.post('/api/harita-nokta-ekle', oturumGerekli, async (req, res) => {
    const d = haritaNoktaDogrula(req.body);
    if (d.hata) return res.json({ success: false, message: d.hata });
    try {
        const adet = await HaritaNokta.countDocuments({ userEmail: req.oturumEmail });
        if (adet >= HARITA_NOKTA_LIMITI) return res.json({ success: false, message: `En fazla ${HARITA_NOKTA_LIMITI} nokta kaydedilebilir. Eskilerini silin.` });
        await new HaritaNokta({ userEmail: req.oturumEmail, ...d.veri }).save();
        await haritaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false, message: 'Nokta kaydedilemedi.' }); }
});

app.post('/api/harita-nokta-guncelle', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    if (!metinMi(g.id) || !mongoose.isValidObjectId(g.id)) return res.json({ success: false, message: 'Geçersiz nokta.' });
    const d = haritaNoktaDogrula(g);
    if (d.hata) return res.json({ success: false, message: d.hata });
    try {
        // Yalnızca oturumdaki kullanıcının kendi noktası değiştirilebilir
        const sonuc = await HaritaNokta.updateOne({ _id: g.id, userEmail: req.oturumEmail }, { $set: d.veri });
        const eslesen = (sonuc && (sonuc.matchedCount !== undefined ? sonuc.matchedCount : sonuc.n)) || 0;
        if (!eslesen) return res.json({ success: false, message: 'Nokta bulunamadı.' });
        await haritaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false, message: 'Nokta güncellenemedi.' }); }
});

// Grup işlemleri: ad değiştirme ve silme (noktalarla birlikte ya da yalnızca grup)
app.post('/api/harita-grup-adlandir', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    const eski = haritaMetniTemizle(g.eski, 40, false), yeni = haritaMetniTemizle(g.yeni, 40, false);
    if (!eski || !yeni) return res.json({ success: false, message: 'Grup adı gerekli.' });
    try {
        await HaritaNokta.updateMany({ userEmail: req.oturumEmail, grup: eski }, { $set: { grup: yeni } });
        await haritaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false, message: 'Grup adı değiştirilemedi.' }); }
});
app.post('/api/harita-grup-sil', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    const grup = haritaMetniTemizle(g.grup, 40, false);
    if (!grup) return res.json({ success: false, message: 'Grup adı gerekli.' });
    try {
        if (g.noktalarla === true) await HaritaNokta.deleteMany({ userEmail: req.oturumEmail, grup });
        else await HaritaNokta.updateMany({ userEmail: req.oturumEmail, grup }, { $set: { grup: '' } });
        await haritaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false, message: 'Grup silinemedi.' }); }
});

app.delete('/api/harita-nokta-sil', oturumGerekli, async (req, res) => {
    const { id } = req.body || {};
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) return res.json({ success: false, message: 'Geçersiz nokta.' });
    try {
        await HaritaNokta.deleteOne({ _id: id, userEmail: req.oturumEmail });
        await haritaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false, message: 'Nokta silinemedi.' }); }
});

// Harita rotaları: sıralı noktalar, yer hızı; her kullanıcı yalnızca kendi rotalarını görür ve değiştirir
const HARITA_ROTA_LIMITI = 300;
const HARITA_ROTA_NOKTA_LIMITI = 100;
const HaritaRotaSchema = new mongoose.Schema({
    userEmail: String,
    ad: String,
    hiz: Number,
    noktalar: [{ _id: false, ad: String, lat: Number, lon: Number }],
    olusturma: { type: Date, default: Date.now },
    guncelleme: { type: Date, default: Date.now }
});
HaritaRotaSchema.index({ userEmail: 1, guncelleme: -1 });
const HaritaRota = mongoose.model('HaritaRota', HaritaRotaSchema, 'harita_rotalar');

function haritaRotaDogrula(g) {
    g = g || {};
    const ad = haritaMetniTemizle(g.ad, 60, false);
    if (!ad) return { hata: 'Rota adı gerekli.' };
    const hizSayi = Number(g.hiz);
    const hiz = Number.isFinite(hizSayi) && hizSayi >= 10 && hizSayi <= 600 ? Math.round(hizSayi) : 100;
    if (!Array.isArray(g.noktalar) || g.noktalar.length < 2) return { hata: 'Rotada en az 2 nokta olmalı.' };
    if (g.noktalar.length > HARITA_ROTA_NOKTA_LIMITI) return { hata: `Bir rotada en fazla ${HARITA_ROTA_NOKTA_LIMITI} nokta olabilir.` };
    const noktalar = [];
    for (let i = 0; i < g.noktalar.length; i++) {
        const n = g.noktalar[i] || {};
        const gecerli = typeof n.lat === 'number' && typeof n.lon === 'number' &&
            Number.isFinite(n.lat) && Number.isFinite(n.lon) &&
            n.lat >= -90 && n.lat <= 90 && n.lon >= -180 && n.lon <= 180;
        if (!gecerli) return { hata: `${i + 1}. noktanın koordinatı geçersiz.` };
        noktalar.push({
            ad: haritaMetniTemizle(n.ad, 40, false) || `WP${i + 1}`,
            lat: Math.round(n.lat * 1e6) / 1e6,
            lon: Math.round(n.lon * 1e6) / 1e6
        });
    }
    return { veri: { ad, hiz, noktalar } };
}

async function haritaRotaYanit(res, email, ekstra) {
    const liste = await HaritaRota.find({ userEmail: email }).sort({ guncelleme: -1 }).lean();
    res.json(Object.assign({
        success: true,
        rotalar: liste.map(r => ({
            id: String(r._id),
            ad: r.ad,
            hiz: r.hiz || 100,
            noktalar: (r.noktalar || []).map(n => ({ ad: n.ad, lat: n.lat, lon: n.lon })),
            guncelleme: r.guncelleme
        }))
    }, ekstra || {}));
}

app.get('/api/harita-rotalar', oturumGerekli, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { await haritaRotaYanit(res, req.oturumEmail); } catch (e) { res.json({ success: false, message: 'Rotalar yüklenemedi.' }); }
});

app.post('/api/harita-rota-kaydet', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    const d = haritaRotaDogrula(g);
    if (d.hata) return res.json({ success: false, message: d.hata });
    try {
        if (g.id !== undefined && g.id !== null && g.id !== '') {
            if (!metinMi(g.id) || !mongoose.isValidObjectId(g.id)) return res.json({ success: false, message: 'Geçersiz rota.' });
            // Yalnızca oturumdaki kullanıcının kendi rotası değiştirilebilir
            const sonuc = await HaritaRota.updateOne({ _id: g.id, userEmail: req.oturumEmail }, { $set: Object.assign({}, d.veri, { guncelleme: new Date() }) });
            const eslesen = (sonuc && (sonuc.matchedCount !== undefined ? sonuc.matchedCount : sonuc.n)) || 0;
            if (!eslesen) return res.json({ success: false, message: 'Rota bulunamadı.' });
            return await haritaRotaYanit(res, req.oturumEmail, { kaydedilenId: String(g.id) });
        }
        const adet = await HaritaRota.countDocuments({ userEmail: req.oturumEmail });
        if (adet >= HARITA_ROTA_LIMITI) return res.json({ success: false, message: `En fazla ${HARITA_ROTA_LIMITI} rota kaydedilebilir. Eskilerini silin.` });
        const kayit = await new HaritaRota(Object.assign({ userEmail: req.oturumEmail }, d.veri)).save();
        await haritaRotaYanit(res, req.oturumEmail, { kaydedilenId: String(kayit._id) });
    } catch (e) { res.json({ success: false, message: 'Rota kaydedilemedi.' }); }
});

app.delete('/api/harita-rota-sil', oturumGerekli, async (req, res) => {
    const { id } = req.body || {};
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) return res.json({ success: false, message: 'Geçersiz rota.' });
    try {
        await HaritaRota.deleteOne({ _id: id, userEmail: req.oturumEmail });
        await haritaRotaYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false, message: 'Rota silinemedi.' }); }
});

// Havaalanı CTR yarıçapları: kullanıcı kendi girdiği değerleri (deniz mili) kendi hesabında tutar
const HARITA_CTR_LIMITI = 200;
const HaritaCtrSchema = new mongoose.Schema({
    userEmail: String,
    icao: String,
    nm: Number,
    guncelleme: { type: Date, default: Date.now }
});
HaritaCtrSchema.index({ userEmail: 1, icao: 1 }, { unique: true });
const HaritaCtr = mongoose.model('HaritaCtr', HaritaCtrSchema, 'harita_ctr');

// Yönetici hesabın CTR değerleri herkese ortak varsayılan olur; kullanıcının kendi değeri ortak değeri geçersiz kılar
const HaritaCtrGenel = mongoose.model('HaritaCtrGenel', new mongoose.Schema({
    icao: { type: String, unique: true },
    nm: Number,
    guncelleme: { type: Date, default: Date.now }
}), 'harita_ctr_genel');

// ENR 6.2 haritasındaki dairesel CTR'ler (ctr-varsayilan.json): yalnızca bir kez, mevcut değerlerin üzerine yazmadan eklenir
(async () => {
    try {
        if (await HaritaCtrGenel.exists({ icao: '_tohum' })) return;
        const v = JSON.parse(fs.readFileSync(path.join(__dirname, 'ctr-varsayilan.json'), 'utf8'));
        const ops = Object.entries(v).filter(([k, nm]) => /^[A-Z]{4}$/.test(k) && Number(nm) > 0).map(([icao, nm]) => ({ updateOne: { filter: { icao }, update: { $setOnInsert: { nm: Number(nm), guncelleme: new Date() } }, upsert: true } }));
        if (ops.length) await HaritaCtrGenel.bulkWrite(ops);
        await HaritaCtrGenel.updateOne({ icao: '_tohum' }, { $set: { nm: 0 } }, { upsert: true });
    } catch (e) { console.error('CTR varsayılanları eklenemedi:', e.message); }
})();

async function haritaCtrYanit(res, email) {
    const ctr = {};
    (await HaritaCtrGenel.find({ icao: { $ne: '_tohum' } }).limit(1000).lean()).forEach(c => { ctr[c.icao] = c.nm; });
    const liste = await HaritaCtr.find({ userEmail: email }).limit(HARITA_CTR_LIMITI).lean();
    if (adminMi(email)) {   // yönetici: kendi listesini ortak listeye yansıt (eksikleri tamamlar)
        const eksik = liste.filter(c => ctr[c.icao] !== c.nm);
        if (eksik.length) await HaritaCtrGenel.bulkWrite(eksik.map(c => ({ updateOne: { filter: { icao: c.icao }, update: { $set: { nm: c.nm, guncelleme: new Date() } }, upsert: true } })));
    }
    liste.forEach(c => { ctr[c.icao] = c.nm; });
    res.json({ success: true, ctr });
}

// Harita ayarları: MapTiler anahtarı (Render ortam değişkeni MAPTILER_KEY). Anahtar tarayıcıya gider; MapTiler panelinde
// "izinli adresler" ile yalnızca bu siteyle sınırlanmalıdır.
app.get('/api/harita-ayar', oturumGerekli, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, maptilerKey: process.env.MAPTILER_KEY || '' });
});

app.get('/api/harita-ctr', oturumGerekli, async (req, res) => {
    try { await haritaCtrYanit(res, req.oturumEmail); }
    catch (e) { res.json({ success: false, message: 'CTR bilgileri alınamadı.' }); }
});

// KML dosyaları: her kullanıcı en fazla 3 dosya ekleyebilir. Tarayıcı KML'yi sadeleştirip parçalar halinde yükler,
// boyut sınırı yoktur (yalnızca veritabanı alanı sınırlar). Parçalar yalnızca dosyanın sahibine verilir.
const HARITA_KML_LIMITI = 3;
const HaritaKml = mongoose.model('HaritaKml', new mongoose.Schema({
    userEmail: { type: String, index: true },
    ad: String, boyut: Number, oge: Number, parca: Number,
    tamam: { type: Boolean, default: false },
    olusturma: { type: Date, default: Date.now }
}), 'harita_kml');
const HaritaKmlParca = mongoose.model('HaritaKmlParca', new mongoose.Schema({
    dosyaId: { type: String, index: true }, sira: Number, veri: String
}), 'harita_kml_parca');
const kmlKaydi = d => ({ id: String(d._id), ad: d.ad, boyut: d.boyut || 0, oge: d.oge || 0 });
async function kmlSahibi(id, email) {
    if (!/^[a-f0-9]{24}$/i.test(String(id || ''))) return null;
    return HaritaKml.findOne({ _id: id, userEmail: email });
}
app.get('/api/harita-kml', oturumGerekli, async (req, res) => {
    try {
        const l = await HaritaKml.find({ userEmail: req.oturumEmail, tamam: true }).sort({ olusturma: 1 }).limit(HARITA_KML_LIMITI).lean();
        res.json({ success: true, dosyalar: l.map(kmlKaydi), limit: HARITA_KML_LIMITI });
    } catch (e) { res.json({ success: false, message: 'KML dosyaları alınamadı.' }); }
});
app.post('/api/harita-kml-baslat', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    const ad = haritaMetniTemizle(g.ad, 60, false) || 'KML';
    const parca = Math.floor(Number(g.parca));
    if (!(parca >= 1 && parca <= 5000)) return res.json({ success: false, message: 'Geçersiz dosya.' });
    try {
        // yarım kalmış eski yüklemeleri temizle
        const eski = await HaritaKml.find({ userEmail: req.oturumEmail, tamam: false, olusturma: { $lt: new Date(Date.now() - 3600 * 1000) } }, '_id').lean();
        for (const e of eski) { await HaritaKmlParca.deleteMany({ dosyaId: String(e._id) }); await HaritaKml.deleteOne({ _id: e._id }); }
        if (await HaritaKml.countDocuments({ userEmail: req.oturumEmail }) >= HARITA_KML_LIMITI) return res.json({ success: false, kod: 'dolu', message: 'En fazla ' + HARITA_KML_LIMITI + ' KML dosyası eklenebilir.' });
        const d = await HaritaKml.create({ userEmail: req.oturumEmail, ad, boyut: Math.max(0, Math.floor(Number(g.boyut)) || 0), oge: Math.max(0, Math.floor(Number(g.oge)) || 0), parca });
        res.json({ success: true, id: String(d._id) });
    } catch (e) { res.json({ success: false, message: 'Yükleme başlatılamadı.' }); }
});
app.post('/api/harita-kml-parca', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    try {
        const d = await kmlSahibi(g.id, req.oturumEmail);
        const sira = Math.floor(Number(g.sira));
        if (!d || d.tamam || !(sira >= 0 && sira < d.parca) || !metinMi(g.veri) || g.veri.length > 3 * 1024 * 1024) return res.json({ success: false, message: 'Parça kabul edilmedi.' });
        await HaritaKmlParca.updateOne({ dosyaId: String(d._id), sira }, { $set: { veri: g.veri } }, { upsert: true });
        res.json({ success: true });
    } catch (e) { res.json({ success: false, message: 'Parça kaydedilemedi.' }); }
});
app.post('/api/harita-kml-bitir', oturumGerekli, async (req, res) => {
    try {
        const d = await kmlSahibi((req.body || {}).id, req.oturumEmail);
        if (!d || d.tamam) return res.json({ success: false, message: 'Dosya bulunamadı.' });
        const p = await HaritaKmlParca.find({ dosyaId: String(d._id) }).sort({ sira: 1 }).lean();
        let ok = p.length === d.parca && p.every((x, i) => x.sira === i);
        if (ok) { try { ok = Array.isArray(JSON.parse(p.map(x => x.veri).join(''))); } catch (e) { ok = false; } }
        if (!ok) { await HaritaKmlParca.deleteMany({ dosyaId: String(d._id) }); await HaritaKml.deleteOne({ _id: d._id }); return res.json({ success: false, message: 'Dosya eksik yüklendi, tekrar deneyin.' }); }
        d.tamam = true; await d.save();
        res.json({ success: true, dosya: kmlKaydi(d) });
    } catch (e) { res.json({ success: false, message: 'Dosya tamamlanamadı.' }); }
});
app.get('/api/harita-kml-icerik', oturumGerekli, async (req, res) => {
    try {
        const d = await kmlSahibi(req.query.id, req.oturumEmail);
        if (!d || !d.tamam) return res.json({ success: false, message: 'Dosya bulunamadı.' });
        const p = await HaritaKmlParca.find({ dosyaId: String(d._id) }).sort({ sira: 1 }).lean();
        res.type('application/json').send('{"success":true,"ogeler":' + p.map(x => x.veri).join('') + '}');
    } catch (e) { res.json({ success: false, message: 'Dosya okunamadı.' }); }
});
app.post('/api/harita-kml-adlandir', oturumGerekli, async (req, res) => {
    const ad = haritaMetniTemizle((req.body || {}).ad, 60, false);
    if (!ad) return res.json({ success: false, message: 'Dosya adı gerekli.' });
    try {
        const d = await kmlSahibi((req.body || {}).id, req.oturumEmail);
        if (!d) return res.json({ success: false, message: 'Dosya bulunamadı.' });
        d.ad = ad; await d.save();
        res.json({ success: true, dosya: kmlKaydi(d) });
    } catch (e) { res.json({ success: false, message: 'Ad değiştirilemedi.' }); }
});
app.post('/api/harita-kml-sil', oturumGerekli, async (req, res) => {
    try {
        const d = await kmlSahibi((req.body || {}).id, req.oturumEmail);
        if (!d) return res.json({ success: false, message: 'Dosya bulunamadı.' });
        await HaritaKmlParca.deleteMany({ dosyaId: String(d._id) });
        await HaritaKml.deleteOne({ _id: d._id });
        res.json({ success: true });
    } catch (e) { res.json({ success: false, message: 'Dosya silinemedi.' }); }
});

app.post('/api/harita-ctr-kaydet', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    const icao = metinMi(g.icao) ? g.icao.trim().toUpperCase() : '';
    if (!/^[A-Z]{4}$/.test(icao)) return res.json({ success: false, message: 'Geçersiz ICAO kodu.' });
    const bos = g.nm === null || g.nm === '' || g.nm === undefined || Number(g.nm) === 0;
    const nm = Number(g.nm);
    if (!bos && (!Number.isFinite(nm) || nm < 0.1 || nm > 100)) return res.json({ success: false, message: 'Yarıçap 0,1 ile 100 NM arasında olmalı.' });
    try {
        if (bos) {
            await HaritaCtr.deleteOne({ userEmail: req.oturumEmail, icao });
            if (adminMi(req.oturumEmail)) await HaritaCtrGenel.deleteOne({ icao });
        } else {
            if (await HaritaCtr.countDocuments({ userEmail: req.oturumEmail }) >= HARITA_CTR_LIMITI && !(await HaritaCtr.exists({ userEmail: req.oturumEmail, icao }))) {
                return res.json({ success: false, message: 'En fazla ' + HARITA_CTR_LIMITI + ' CTR kaydedilebilir.' });
            }
            await HaritaCtr.updateOne({ userEmail: req.oturumEmail, icao }, { $set: { nm: Math.round(nm * 100) / 100, guncelleme: new Date() } }, { upsert: true });
            if (adminMi(req.oturumEmail)) await HaritaCtrGenel.updateOne({ icao }, { $set: { nm: Math.round(nm * 100) / 100, guncelleme: new Date() } }, { upsert: true });
        }
        await haritaCtrYanit(res, req.oturumEmail);
    } catch (e) { res.json({ success: false, message: 'CTR kaydedilemedi.' }); }
});

app.post('/api/add-template', oturumGerekli, async (req, res) => {
    const g = req.body || {};
    const ad = metinMi(g.ad) ? g.ad.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    if (!ad) return res.json({ success: false, message: 'Şablon adı gerekli.' });
    if (ad.length > 30) return res.json({ success: false, message: 'Şablon adı en fazla 30 karakter olabilir.' });

    // Uçuş alanları normal uçuşla aynı kurallarla doğrulanır (tarih şablonda tutulmaz)
    const d = ucusGovdesiniDogrula({ ...g, tarih: new Date().toISOString().slice(0, 10) });
    if (d.hata) return res.json({ success: false, message: d.hata });

    try {
        const sonuc = await User.updateOne(
            { email: req.oturumEmail, [`sablonlar.${SABLON_LIMITI - 1}`]: { $exists: false } },
            { $push: { sablonlar: { ad, havaAraciTipi: d.veri.havaAraciTipi, egitimTipi: d.veri.egitimTipi, sure: d.veri.sure, gorevAciklamasi: d.veri.gorevAciklamasi } } }
        );
        const degisen = (sonuc && (sonuc.modifiedCount !== undefined ? sonuc.modifiedCount : sonuc.nModified)) || 0;
        if (!degisen) return res.json({ success: false, message: `En fazla ${SABLON_LIMITI} şablon kaydedebilirsiniz. Önce birini silin.` });
        const user = await User.findOne({ email: req.oturumEmail }, 'sablonlar').lean();
        res.json({ success: true, sablonlar: sablonListesiHazirla(user && user.sablonlar) });
    } catch (e) { res.json({ success: false }); }
});

app.post('/api/delete-template', oturumGerekli, async (req, res) => {
    const { id } = req.body || {};
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) return res.json({ success: false, message: 'Geçersiz şablon.' });
    try {
        await User.updateOne({ email: req.oturumEmail }, { $pull: { sablonlar: { _id: id } } });
        const user = await User.findOne({ email: req.oturumEmail }, 'sablonlar').lean();
        res.json({ success: true, sablonlar: sablonListesiHazirla(user && user.sablonlar) });
    } catch (e) { res.json({ success: false }); }
});

app.post('/api/update-flight', oturumGerekli, async (req, res) => {
    const govde = req.body || {};
    if (!metinMi(govde.id) || !mongoose.isValidObjectId(govde.id)) {
        return res.json({ success: false, message: "Geçersiz kayıt." });
    }
    const d = ucusGovdesiniDogrula(govde);
    if (d.hata) return res.json({ success: false, message: d.hata });

    try {
        // Sadece oturumdaki kullanıcının kendi kaydı güncellenir
        const sonuc = await Flight.findOneAndUpdate({ _id: govde.id, userEmail: req.oturumEmail }, { $set: d.veri }, { new: true });
        if (!sonuc) return res.json({ success: false, message: "Kayıt bulunamadı." });
        res.json({ success: true });
    } catch (e) { res.json({ success: false }); }
});

app.post('/api/add-flight', oturumGerekli, async (req, res) => {
    const d = ucusGovdesiniDogrula(req.body);
    if (d.hata) return res.json({ success: false, message: d.hata });

    try {
        await new Flight({ userEmail: req.oturumEmail, ...d.veri }).save();
        res.json({ success: true });
    } catch (e) { res.json({ success: false }); }
});

// =====================================================================
// YÖNETİM PANELİ
// Yalnızca ADMIN_EMAIL ortam değişkenindeki hesap(lar) erişebilir.
// Yönetici olmayanlara her adres 404 döner (sayfanın varlığı belli olmaz).
// =====================================================================

function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Eski kayıtlarda e-posta büyük/küçük harf karışık saklanmış olabilir; bu yüzden harfe duyarsız eşleşir
function emailFiltresi(email) {
    return new RegExp('^' + escapeRegex(email) + '$', 'i');
}

function epostaTemizle(deger) {
    return metinMi(deger) ? deger.trim().toLowerCase() : '';
}

function donemSiniri() {
    const simdi = new Date();
    const yil = simdi.getMonth() >= 8 ? simdi.getFullYear() + 1 : simdi.getFullYear();
    return { yil, bas: `${yil - 1}-09-01`, bit: `${yil}-09-01` };
}

function gunOncesiTarih(gun) {
    return new Date(Date.now() - gun * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

// Uçuş formunu doğrular; kullanıcı ve yönetici aynı kuralları kullanır
function ucusGovdesiniDogrula(g) {
    g = g || {};
    if (!metinMi(g.tarih) || !/^\d{4}-\d{2}-\d{2}$/.test(g.tarih) || !gercekTarih(g.tarih)) {
        return { hata: "Geçersiz tarih." };
    }
    if (!HAVA_ARACLARI_LISTESI.includes(g.havaAraciTipi)) {
        return { hata: "Geçersiz hava aracı." };
    }
    if (!EGITIM_TIPLERI.includes(g.egitimTipi)) {
        return { hata: "Geçersiz eğitim sınıflandırması." };
    }
    const dakika = sureyiDakikayaCevir(g.sure);
    if (dakika === null || dakika <= 0) {
        return { hata: "Geçersiz uçuş süresi. Örnek: 2:10 veya 2.5" };
    }
    // 24 saati aşan süre yalnızca "toplu giriş" kutucuğu işaretliyse kabul edilir
    const topluIstendi = g.toplu === true;
    const ustSinir = topluIstendi ? TOPLU_SURE_LIMITI_SAAT * 60 : 24 * 60;
    if (dakika > ustSinir) {
        return { hata: topluIstendi
            ? `Toplu süre ${TOPLU_SURE_LIMITI_SAAT} saatten uzun olamaz.`
            : "Uçuş süresi 24 saatten uzun olamaz. Daha uzun eskiye dönük süre için \"toplu giriş\" kutucuğunu işaretleyin." };
    }
    return {
        veri: {
            tarih: g.tarih,
            havaAraciTipi: g.havaAraciTipi,
            egitimTipi: g.egitimTipi,
            sure: dakikayiSaatMetnine(dakika),
            toplu: dakika > 24 * 60,
            gorevAciklamasi: metinMi(g.gorevAciklamasi) ? g.gorevAciklamasi.trim().substring(0, 1000) : ''
        }
    };
}

function geciciSifreUret() {
    const BUYUK = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const KUCUK = 'abcdefghijkmnpqrstuvwxyz';
    const RAKAM = '23456789';
    const hepsi = BUYUK + KUCUK + RAKAM;
    const sec = (k) => k[crypto.randomInt(k.length)];
    const harfler = [sec(BUYUK), sec(KUCUK), sec(RAKAM)];
    while (harfler.length < 10) harfler.push(sec(hepsi));
    for (let i = harfler.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [harfler[i], harfler[j]] = [harfler[j], harfler[i]];
    }
    return harfler.join('');
}

async function logYaz(admin, islem, hedef, detay) {
    try {
        await new AdminLog({ admin, islem, hedef, detay: String(detay || '').substring(0, 500) }).save();
    } catch (e) {
        console.error('Yönetim günlüğü yazılamadı:', e);
    }
}

// Sayfa istekleri için: yönetici değilse 404
function adminSayfaGerekli(req, res, next) {
    const oturum = oturumOku(req);
    if (!oturum || !adminMi(oturum.email)) return res.status(404).send('Bulunamadı');
    req.adminEmail = oturum.email;
    if (!oturum.kalici) oturumCerezYaz(req, res, oturum.email, false);
    next();
}

// API istekleri için: yönetici değilse 404; değişiklik isteklerinde özel başlık şart
// (başka bir sitedeki form veya betik bu başlığı gönderemez)
function adminApiGerekli(req, res, next) {
    const oturum = oturumOku(req);
    if (!oturum || !adminMi(oturum.email)) return res.status(404).json({ success: false, message: 'Bulunamadı' });
    if (req.method !== 'GET' && req.headers['x-yonetim'] !== '1') {
        return res.status(403).json({ success: false, message: 'Geçersiz istek.' });
    }
    req.adminEmail = oturum.email;
    if (!oturum.kalici) oturumCerezYaz(req, res, oturum.email, false);
    next();
}

const ADMIN_DOSYALARI = {
    '/admin': 'index.html',
    '/admin/admin.css': 'admin.css',
    '/admin/admin.js': 'admin.js'
};
Object.keys(ADMIN_DOSYALARI).forEach(url => {
    app.get(url, adminSayfaGerekli, (req, res) => {
        const yol = path.join(__dirname, 'admin', ADMIN_DOSYALARI[url]);
        if (!fs.existsSync(yol)) {
            console.error(`❌ Yönetim dosyası bulunamadı: ${yol}`);
            return res.status(404).send('Yönetim dosyası sunucuda bulunamadı.');
        }
        res.set('Cache-Control', 'no-store');
        res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
        res.sendFile(yol);
    });
});

// Tüm kullanıcılar için uçuş sayısı, toplam saat, dönem saati ve son uçuş tarihi
async function kullaniciOzetleriniHesapla() {
    const [kullanicilar, ucuslar] = await Promise.all([
        User.find({}, 'email profil.donemHedefSaat askida onayBekliyor sonGiris').lean(),
        Flight.find({}, 'userEmail tarih sure').lean()
    ]);
    const donem = donemSiniri();
    const harita = new Map();
    kullanicilar.forEach(u => {
        const e = String(u.email || '').toLowerCase();
        harita.set(e, {
            email: u.email,
            kayit: u._id && u._id.getTimestamp ? u._id.getTimestamp().toISOString() : null,
            ucusSayisi: 0,
            toplamDakika: 0,
            donemDakika: 0,
            hedefDakika: ((u.profil && u.profil.donemHedefSaat) || DONEM_HEDEF_SAAT) * 60,
            sonUcus: null,
            askida: u.askida === true,
            onayBekliyor: u.onayBekliyor === true,
            sonGiris: u.sonGiris ? new Date(u.sonGiris).toISOString() : null
        });
    });
    ucuslar.forEach(f => {
        const k = harita.get(String(f.userEmail || '').toLowerCase());
        if (!k) return;
        const dk = sureMetniDakika(f.sure);
        k.ucusSayisi++;
        k.toplamDakika += dk;
        if (f.tarih && f.tarih >= donem.bas && f.tarih < donem.bit) k.donemDakika += dk;
        if (f.tarih && (!k.sonUcus || f.tarih > k.sonUcus)) k.sonUcus = f.tarih;
    });
    return { liste: Array.from(harita.values()), donem };
}

app.get('/api/admin/kullanicilar', adminApiGerekli, async (req, res) => {
    try {
        const { liste, donem } = await kullaniciOzetleriniHesapla();
        const simdi = new Date();
        const ayBasi = new Date(simdi.getFullYear(), simdi.getMonth(), 1);
        const otuzGun = gunOncesiTarih(30);
        const ozet = {
            kullaniciSayisi: liste.length,
            onayBekleyen: liste.filter(u => u.onayBekliyor).length,
            buAyKayit: liste.filter(u => u.kayit && new Date(u.kayit) >= ayBasi).length,
            aktif30: liste.filter(u => u.sonUcus && u.sonUcus >= otuzGun).length,
            ucusSayisi: liste.reduce((t, u) => t + u.ucusSayisi, 0),
            toplamDakika: liste.reduce((t, u) => t + u.toplamDakika, 0),
            donemDakika: liste.reduce((t, u) => t + u.donemDakika, 0)
        };
        res.json({ success: true, ozet, kullanicilar: liste, donem: { yil: donem.yil, bas: donem.bas, bit: donem.bit, hedefDakika: DONEM_HEDEF_SAAT * 60 }, adminEmail: req.adminEmail });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Liste alınamadı.' });
    }
});

app.get('/api/admin/kullanici', adminApiGerekli, async (req, res) => {
    const email = epostaTemizle(req.query && req.query.email);
    if (!email) return res.json({ success: false, message: 'E-posta gerekli.' });
    try {
        const user = await User.findOne({ email }, 'email profil.donemHedefSaat askida onayBekliyor sonGiris yoneticiNotu').lean();
        if (!user) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });

        const ucuslar = await Flight.find({ userEmail: emailFiltresi(email) })
            .sort({ tarih: -1 })
            .lean();
        const tarihler = await ReportDate.find({ userEmail: emailFiltresi(email) }).lean();
        const donem = donemSiniri();

        res.json({
            success: true,
            kullanici: {
                email: user.email,
                kayit: user._id && user._id.getTimestamp ? user._id.getTimestamp().toISOString() : null,
                askida: user.askida === true,
                onayBekliyor: user.onayBekliyor === true,
                sonGiris: user.sonGiris ? new Date(user.sonGiris).toISOString() : null,
                not: user.yoneticiNotu || ''
            },
            ucuslar: ucuslar.map(f => ({
                id: String(f._id),
                tarih: f.tarih,
                havaAraciTipi: f.havaAraciTipi,
                egitimTipi: f.egitimTipi,
                sure: f.sure,
                gorevAciklamasi: f.gorevAciklamasi || ''
            })),
            tarihler: tarihler.map(t => ({ alan: t.alan, tarih: t.tarih })),
            donem: { yil: donem.yil, bas: donem.bas, bit: donem.bit, hedefDakika: ((user.profil && user.profil.donemHedefSaat) || DONEM_HEDEF_SAAT) * 60 },
            araclar: HAVA_ARACLARI_LISTESI,
            egitimTipleri: EGITIM_TIPLERI
        });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Kullanıcı bilgisi alınamadı.' });
    }
});

// Hesabı askıya alır / askıyı kaldırır (veriler silinmez, giriş yapılamaz)
app.post('/api/admin/askiya-al', adminApiGerekli, async (req, res) => {
    const email = epostaTemizle(req.body && req.body.email);
    const askida = req.body && req.body.askida === true;
    if (!email) return res.json({ success: false, message: 'E-posta gerekli.' });
    if (adminMi(email)) return res.json({ success: false, message: 'Yönetici hesapları askıya alınamaz.' });
    try {
        const user = await User.findOne({ email }, 'email').lean();
        if (!user) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });
        await User.updateOne({ email }, { $set: { askida } });
        await logYaz(req.adminEmail, askida ? 'Hesap askıya alındı' : 'Askı kaldırıldı', email, '');
        res.json({ success: true, askida });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'İşlem yapılamadı.' });
    }
});

// Yeni kaydı onaylar (giriş izni verir). Reddetmek için hesap silinir.
app.post('/api/admin/onayla', adminApiGerekli, async (req, res) => {
    const email = epostaTemizle(req.body && req.body.email);
    if (!email) return res.json({ success: false, message: 'E-posta gerekli.' });
    try {
        const user = await User.findOne({ email }, 'email onayBekliyor').lean();
        if (!user) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });
        if (!user.onayBekliyor) return res.json({ success: true, onayBekliyor: false });
        await User.updateOne({ email }, { $set: { onayBekliyor: false } });
        await logYaz(req.adminEmail, 'Kayıt onaylandı', email, '');
        res.json({ success: true, onayBekliyor: false });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'İşlem yapılamadı.' });
    }
});

// Yönetici notu: yalnızca yönetim panelinde görünür, kullanıcıya hiçbir yerde gösterilmez
const YONETICI_NOTU_MAX = 500;
app.post('/api/admin/not', adminApiGerekli, async (req, res) => {
    const email = epostaTemizle(req.body && req.body.email);
    const ham = req.body && req.body.not;
    if (!email) return res.json({ success: false, message: 'E-posta gerekli.' });
    if (ham !== undefined && ham !== null && typeof ham !== 'string') return res.json({ success: false, message: 'Geçersiz not.' });
    const not = String(ham || '').trim();
    if (not.length > YONETICI_NOTU_MAX) return res.json({ success: false, message: `Not en fazla ${YONETICI_NOTU_MAX} karakter olabilir.` });
    try {
        const user = await User.findOne({ email }, 'email').lean();
        if (!user) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });
        await User.updateOne({ email }, { $set: { yoneticiNotu: not } });
        await logYaz(req.adminEmail, not ? 'Not güncellendi' : 'Not silindi', email, not ? `${not.length} karakter` : '');
        res.json({ success: true, not });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Not kaydedilemedi.' });
    }
});

// Geçici şifre üretir ve kaydeder; yeni şifre yalnızca bu yanıtta görünür
app.post('/api/admin/sifre-sifirla', adminApiGerekli, async (req, res) => {
    const email = epostaTemizle(req.body && req.body.email);
    try {
        const user = await User.findOne({ email });
        if (!user) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });

        const sifre = geciciSifreUret();
        user.password = await bcrypt.hash(sifre, 10);
        await user.save();
        await logYaz(req.adminEmail, 'Şifre sıfırlandı', email, 'Geçici şifre üretildi');
        res.json({ success: true, sifre });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Şifre sıfırlanamadı.' });
    }
});

// Hesabı, uçuşlarını ve kayıtlı tarihlerini siler. Onay için e-postanın aynen yazılması gerekir.
app.delete('/api/admin/kullanici', adminApiGerekli, async (req, res) => {
    const email = epostaTemizle(req.body && req.body.email);
    const onay = epostaTemizle(req.body && req.body.onay);
    if (!email || onay !== email) return res.json({ success: false, message: 'Onay için e-posta adresini aynen yazın.' });
    if (email === req.adminEmail) return res.json({ success: false, message: 'Kendi hesabınızı buradan silemezsiniz.' });

    try {
        const user = await User.findOne({ email });
        if (!user) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });

        const ucusSonuc = await Flight.deleteMany({ userEmail: emailFiltresi(email) });
        await DeletedFlight.deleteMany({ userEmail: emailFiltresi(email) });
        await Ajanda.deleteMany({ userEmail: emailFiltresi(email) });
        await HaritaNokta.deleteMany({ userEmail: emailFiltresi(email) });
        await HaritaRota.deleteMany({ userEmail: emailFiltresi(email) });
        await HaritaCtr.deleteMany({ userEmail: emailFiltresi(email) });
        const tarihSonuc = await ReportDate.deleteMany({ userEmail: emailFiltresi(email) });
        await User.deleteOne({ email });

        const ucusAdedi = (ucusSonuc && ucusSonuc.deletedCount) || 0;
        const tarihAdedi = (tarihSonuc && tarihSonuc.deletedCount) || 0;
        await logYaz(req.adminEmail, 'Hesap silindi', email, `${ucusAdedi} uçuş ve ${tarihAdedi} tarih kaydı da silindi`);
        res.json({ success: true, silinenUcus: ucusAdedi });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Hesap silinemedi.' });
    }
});

app.post('/api/admin/ucus', adminApiGerekli, async (req, res) => {
    const email = epostaTemizle(req.body && req.body.email);
    // Yönetici toplu (24 saati aşan) kayıt girebilir; "toplu" işareti süreye göre sunucuda belirlenir
    const d = ucusGovdesiniDogrula({ ...(req.body || {}), toplu: true });
    if (d.hata) return res.json({ success: false, message: d.hata });
    try {
        const user = await User.findOne({ email }, 'email').lean();
        if (!user) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });

        await new Flight({ userEmail: user.email, ...d.veri }).save();
        await logYaz(req.adminEmail, 'Uçuş eklendi', email, `${d.veri.tarih} ${d.veri.havaAraciTipi} ${d.veri.egitimTipi} ${d.veri.sure}`);
        res.json({ success: true });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Uçuş eklenemedi.' });
    }
});

app.put('/api/admin/ucus', adminApiGerekli, async (req, res) => {
    const id = req.body && req.body.id;
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) return res.json({ success: false, message: 'Geçersiz kayıt.' });
    const d = ucusGovdesiniDogrula({ ...(req.body || {}), toplu: true });
    if (d.hata) return res.json({ success: false, message: d.hata });
    try {
        const ucus = await Flight.findById(id);
        if (!ucus) return res.json({ success: false, message: 'Uçuş kaydı bulunamadı.' });

        const eski = `${ucus.tarih} ${ucus.havaAraciTipi} ${ucus.egitimTipi} ${ucus.sure}`;
        ucus.tarih = d.veri.tarih;
        ucus.havaAraciTipi = d.veri.havaAraciTipi;
        ucus.egitimTipi = d.veri.egitimTipi;
        ucus.sure = d.veri.sure;
        ucus.toplu = d.veri.toplu;
        ucus.gorevAciklamasi = d.veri.gorevAciklamasi;
        await ucus.save();
        await logYaz(req.adminEmail, 'Uçuş düzenlendi', String(ucus.userEmail || '').toLowerCase(), `Önce: ${eski} → Sonra: ${d.veri.tarih} ${d.veri.havaAraciTipi} ${d.veri.egitimTipi} ${d.veri.sure}`);
        res.json({ success: true });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Uçuş güncellenemedi.' });
    }
});

app.delete('/api/admin/ucus', adminApiGerekli, async (req, res) => {
    const id = req.body && req.body.id;
    if (!metinMi(id) || !mongoose.isValidObjectId(id)) return res.json({ success: false, message: 'Geçersiz kayıt.' });
    try {
        const ucus = await Flight.findByIdAndDelete(id);
        if (!ucus) return res.json({ success: false, message: 'Uçuş kaydı bulunamadı.' });
        await logYaz(req.adminEmail, 'Uçuş silindi', String(ucus.userEmail || '').toLowerCase(), `${ucus.tarih} ${ucus.havaAraciTipi} ${ucus.egitimTipi} ${ucus.sure}`);
        res.json({ success: true });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Uçuş silinemedi.' });
    }
});

// Muayene, alet kart ve standardizasyon başlangıç tarihleri. Boş tarih gönderilirse kayıt temizlenir.
app.post('/api/admin/tarih', adminApiGerekli, async (req, res) => {
    const email = epostaTemizle(req.body && req.body.email);
    const { alan, tarih } = req.body || {};
    if (!IZINLI_TARIH_ALANLARI.includes(alan)) return res.json({ success: false, message: 'Geçersiz alan.' });
    try {
        const user = await User.findOne({ email }, 'email').lean();
        if (!user) return res.json({ success: false, message: 'Kullanıcı bulunamadı.' });

        if (tarih === '' || tarih === null || tarih === undefined) {
            await ReportDate.deleteMany({ userEmail: emailFiltresi(email), alan });
            await logYaz(req.adminEmail, 'Tarih temizlendi', email, alan);
            return res.json({ success: true });
        }
        if (!metinMi(tarih) || !/^\d{4}-\d{2}-\d{2}$/.test(tarih) || !gercekTarih(tarih)) {
            return res.json({ success: false, message: 'Geçersiz tarih.' });
        }
        await ReportDate.findOneAndUpdate({ userEmail: email, alan }, { tarih }, { upsert: true, new: true });
        await logYaz(req.adminEmail, 'Tarih değiştirildi', email, `${alan} = ${tarih}`);
        res.json({ success: true });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Tarih kaydedilemedi.' });
    }
});

// Duyuru: yönetici bir metin yayınlar, kullanıcılar panele girince üstte görür. Boş metin duyuruyu kaldırır.
app.get('/api/admin/duyuru', adminApiGerekli, async (req, res) => {
    res.json({ success: true, duyuru: await aktifDuyuruGetir(), sinir: DUYURU_MAX_KARAKTER });
});
app.post('/api/admin/duyuru', adminApiGerekli, async (req, res) => {
    const ham = req.body && req.body.metin;
    if (ham !== undefined && ham !== null && typeof ham !== 'string') return res.json({ success: false, message: 'Geçersiz metin.' });
    const metin = String(ham || '').replace(/\s+/g, ' ').trim();
    if (metin.length > DUYURU_MAX_KARAKTER) return res.json({ success: false, message: `Duyuru en fazla ${DUYURU_MAX_KARAKTER} karakter olabilir.` });
    try {
        await Duyuru.deleteMany({});
        if (!metin) {
            await logYaz(req.adminEmail, 'Duyuru kaldırıldı', '-', '');
            return res.json({ success: true, duyuru: null });
        }
        await new Duyuru({ metin, yazar: req.adminEmail, tarih: new Date() }).save();
        await logYaz(req.adminEmail, 'Duyuru yayınlandı', '-', metin);
        res.json({ success: true, duyuru: await aktifDuyuruGetir() });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Duyuru kaydedilemedi.' });
    }
});

app.get('/api/admin/gunluk', adminApiGerekli, async (req, res) => {
    try {
        const kayitlar = await AdminLog.find({}).sort({ zaman: -1 }).limit(200).lean();
        res.json({
            success: true,
            kayitlar: kayitlar.map(k => ({ zaman: k.zaman, admin: k.admin, islem: k.islem, hedef: k.hedef, detay: k.detay }))
        });
    } catch (e) {
        console.error(e);
        res.json({ success: false, message: 'Geçmiş alınamadı.' });
    }
});

// CSV: Excel'in Türkçe ayarlarında doğru açılması için ayırıcı ";" ve BOM kullanılır.
// "=", "+", "-", "@" ile başlayan hücreler formül sayılmasın diye başına ' eklenir.
function csvHucre(deger) {
    let s = String(deger === undefined || deger === null ? '' : deger);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    if (/[";\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
}

function csvGonder(res, dosyaAdi, satirlar) {
    const govde = '﻿' + satirlar.map(s => s.map(csvHucre).join(';')).join('\r\n') + '\r\n';
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${dosyaAdi}"`);
    res.set('Cache-Control', 'no-store');
    res.send(govde);
}

app.get('/api/admin/csv', adminApiGerekli, async (req, res) => {
    const tur = req.query && req.query.tur;
    const bugun = new Date().toISOString().slice(0, 10);
    try {
        if (tur === 'kullanicilar') {
            const { liste } = await kullaniciOzetleriniHesapla();
            const satirlar = [['E-posta', 'Kayıt Tarihi', 'Uçuş Sayısı', 'Toplam Saat', 'Dönem Saati', 'Son Uçuş']];
            liste.forEach(u => satirlar.push([
                u.email,
                u.kayit ? u.kayit.slice(0, 10) : '',
                u.ucusSayisi,
                dakikayiSaatMetnine(u.toplamDakika),
                dakikayiSaatMetnine(u.donemDakika),
                u.sonUcus || ''
            ]));
            return csvGonder(res, `kullanicilar-${bugun}.csv`, satirlar);
        }
        if (tur === 'ucuslar') {
            const ucuslar = await Flight.find({}).sort({ userEmail: 1, tarih: -1 }).lean();
            const satirlar = [['E-posta', 'Tarih', 'Hava Aracı', 'Eğitim', 'Süre', 'Görev Açıklaması']];
            ucuslar.forEach(f => satirlar.push([f.userEmail, f.tarih, f.havaAraciTipi, f.egitimTipi, f.sure, f.gorevAciklamasi || '']));
            return csvGonder(res, `ucuslar-${bugun}.csv`, satirlar);
        }
        res.status(400).json({ success: false, message: 'Geçersiz tür.' });
    } catch (e) {
        console.error(e);
        res.status(500).json({ success: false, message: 'Dışa aktarılamadı.' });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("🚀 Sunucu aktif."));
