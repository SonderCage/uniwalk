const QRCode = require('qrcode');
const fs = require('fs');

const url = process.argv[2];
if (!url || !/^https:\/\//.test(url)) {
  console.log('Usage: node make-qr.js https://uniwalk.onrender.com/index.html');
  process.exit(1);
}

(async () => {
  fs.mkdirSync('qr', { recursive: true });
  const opts = { errorCorrectionLevel: 'M', margin: 4 };

  await QRCode.toFile('qr/uniwalk-qr.png', url, {
    ...opts,
    width: 1200,
    color: { dark: '#000000', light: '#ffffff' }
  });
  fs.writeFileSync('qr/uniwalk-qr.svg', await QRCode.toString(url, { ...opts, type: 'svg' }));

  console.log('Created qr/uniwalk-qr.png and qr/uniwalk-qr.svg for ' + url);
})();