const { Client } = require('@notionhq/client');

// 이미지 바이너리(JPEG/PNG)에서 가로·세로 픽셀 크기를 읽어 실제 책등(세로로 긴 비율)인지 판별
function isSpineAspectRatio(buffer) {
  if (!buffer || buffer.length < 24) return false;

  let width = 0;
  let height = 0;

  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
    width = buffer.readUInt32BE(16);
    height = buffer.readUInt32BE(20);
  } else if (buffer[0] === 0xFF && buffer[1] === 0xD8) {
    let i = 2;
    while (i < buffer.length - 9) {
      if (buffer[i] === 0xFF) {
        const marker = buffer[i + 1];
        if (marker === 0xC0 || marker === 0xC1 || marker === 0xC2) {
          height = buffer.readUInt16BE(i + 5);
          width = buffer.readUInt16BE(i + 7);
          break;
        }
        const segmentLength = buffer.readUInt16BE(i + 2);
        i += 2 + segmentLength;
      } else {
        i++;
      }
    }
  }

  if (width === 0 || height === 0) return false;
  // 실제 책등은 세로가 가로보다 최소 2.5배 이상 길어야 함 (앞/뒷표지 혼입 차단)
  return height >= width * 2.5;
}

// 다음(Daum)에서 예스24 상품 번호를 추출한 뒤 실제 책등 전용 URL(/S/L, /S/XL) 검증
async function fetchYes24SpineViaDaum(title, author, daumUrl) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept-Language': 'ko-KR,ko;q=0.9'
  };

  try {
    let goodsId = '';

    // 1. 카카오 API가 준 다음 책 상세페이지 URL에서 예스24 상품 링크(Goods/숫자) 추출
    if (daumUrl) {
      const daumRes = await fetch(daumUrl, { headers });
      const daumHtml = await daumRes.text();
      const yesMatch = daumHtml.match(/yes24\.com\/Product\/Goods\/(\d+)/i) ||
                       daumHtml.match(/GoodsNo=(\d+)/i);
      if (yesMatch && yesMatch[1]) {
        goodsId = yesMatch[1];
      }
    }

    // 2. 다음 상세페이지에서 못 찾았을 경우 다음 웹검색에서 예스24 상품 번호 추출
    if (!goodsId) {
      const cleanTitle = title.replace(/\([^)]*\)/g, '').trim();
      const q = encodeURIComponent(`site:yes24.com/Product/Goods ${cleanTitle} ${author}`);
      const searchRes = await fetch(`https://search.daum.net/search?w=web&q=${q}`, { headers });
      const searchHtml = await searchRes.text();
      const webMatch = searchHtml.match(/yes24\.com\/Product\/Goods\/(\d+)/i);
      if (webMatch && webMatch[1]) {
        goodsId = webMatch[1];
      }
    }

    if (!goodsId) return '';

    // 3. 예스24 실제 책등(Side) 이미지 경로 후보군 (/B/L은 뒷표지이므로 제외하고 /S/L, /S/XL 확인)
    const spineCandidates = [
      `https://image.yes24.com/goods/${goodsId}/S/L`,
      `https://image.yes24.com/goods/${goodsId}/S/XL`,
      `https://image.yes24.com/goods/${goodsId}/S/M`
    ];

    for (const spineUrl of spineCandidates) {
      const imgCheck = await fetch(spineUrl, {
        method: 'GET',
        headers: { ...headers, 'Referer': 'https://www.yes24.com/' }
      });

      const contentType = imgCheck.headers.get('content-type') || '';
      if (imgCheck.ok && contentType.startsWith('image/')) {
        const buffer = Buffer.from(await imgCheck.arrayBuffer());
        // 용량이 1KB 이상이고 세로/가로 비율이 실제 책등(2.5배 이상)일 때만 채택
        if (buffer.length > 1000 && isSpineAspectRatio(buffer)) {
          return spineUrl;
        }
      }
    }

    return '';
  } catch (e) {
    return '';
  }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // 예스24 이미지 핫링크 차단 우회 프록시
  if (req.method === 'GET' && req.query.img) {
    try {
      const imgRes = await fetch(req.query.img, {
        headers: {
          'Referer': 'https://www.yes24.com/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      if (!imgRes.ok) return res.status(404).end();
      const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
      const buffer = Buffer.from(await imgRes.arrayBuffer());
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.status(200).send(buffer);
    } catch (e) {
      return res.status(500).end();
    }
  }

  const notion = new Client({ auth: process.env.NOTION_API_KEY });
  const databaseId = process.env.NOTION_DATABASE_ID;
  const kakaoKey = process.env.KAKAO_REST_API_KEY;

  // 1. 카카오 책 검색 API 요청 (?q=검색어)
  if (req.method === 'GET' && req.query.q) {
    try {
      const q = encodeURIComponent(req.query.q);
      const url = `https://dapi.kakao.com/v3/search/book?query=${q}&size=10`;
      const response = await fetch(url, {
        headers: { Authorization: `KakaoAK ${kakaoKey}` }
      });
      const data = await response.json();

      if (data.errorType) {
        return res.status(400).json({ error: `${data.errorType}: ${data.message}` });
      }

      const items = (data.documents || []).map((book) => ({
        title: book.title || '',
        author: (book.authors || []).join(', '),
        publisher: book.publisher || '',
        cover: book.thumbnail || '',
        url: book.url || ''
      }));

      return res.status(200).json({ items });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  // 2. 선택한 책을 노션 DB에 자동 등록
  if (req.method === 'POST') {
    try {
      const { title, author, publisher, pages, cover, url, status } = req.body;
      const today = new Date().toISOString().split('T')[0];

      const autoSpineUrl = await fetchYes24SpineViaDaum(title, author, url);

      const properties = {
        '책 제목': { title: [{ text: { content: title } }] },
        '저자': { rich_text: [{ text: { content: author || '' } }] },
        '총 페이지': { number: Number(pages) || 0 },
        '현황': { status: { name: status || '완료' } }
      };

      if (publisher) {
        properties['출판사'] = { select: { name: publisher } };
      }

      if (status === '완료' || status === '완독') {
        properties['완독일'] = { date: { start: today } };
      }

      if (cover) {
        properties['책 표지'] = {
          files: [{ name: 'cover.jpg', type: 'external', external: { url: cover } }]
        };
      }

      if (autoSpineUrl) {
        properties['책등 이미지'] = {
          files: [{ name: 'spine.jpg', type: 'external', external: { url: autoSpineUrl } }]
        };
      }

      const created = await notion.pages.create({
        parent: { database_id: databaseId },
        properties
      });

      return res.status(200).json({ success: true, id: created.id, spineFound: !!autoSpineUrl });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  // 3. 기본 책장 목록 불러오기 (GET)
  try {
    const response = await notion.databases.query({
      database_id: databaseId,
      sorts: [{ property: '완독일', direction: 'ascending' }]
    });

    const books = response.results.map((page) => {
      const props = page.properties;
      const title = props['책 제목']?.title?.[0]?.plain_text || '제목 없음';
      const author = props['저자']?.rich_text?.[0]?.plain_text || '';
      const publisher = props['출판사']?.select?.name || props['출판사']?.rich_text?.[0]?.plain_text || '';
      const finishDate = props['완독일']?.date?.start || '';
      const year = finishDate ? finishDate.substring(0, 4) : '미정';
      const pages = props['총 페이지']?.number || 0;
      const status = props['현황']?.status?.name || props['현황']?.select?.name || '';

      const spineFiles = props['책등 이미지']?.files || [];
      let spineImg = spineFiles[0]?.file?.url || spineFiles[0]?.external?.url || '';
      if (spineImg.includes('image.yes24.com')) {
        spineImg = `/api/books?img=${encodeURIComponent(spineImg)}`;
      }

      const coverFiles = props['책 표지']?.files || [];
      const coverImg = coverFiles[0]?.file?.url || coverFiles[0]?.external?.url || '';

      return { id: page.id, url: page.url, title, author, publisher, year, pages, status, spineImg, coverImg };
    });

    return res.status(200).json({ books });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};
