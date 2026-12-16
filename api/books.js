const { Client } = require('@notionhq/client');

// 예스24 검색 및 상품 상세 페이지에서 실제 책등 이미지 URL 추출
async function fetchYes24Spine(title, author) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    'Accept-Language': 'ko-KR,ko;q=0.9',
    'Referer': 'https://www.yes24.com/'
  };

  try {
    const cleanTitle = title.replace(/\([^)]*\)/g, '').trim();
    const query = encodeURIComponent(`${cleanTitle} ${author}`.trim());

    // 예스24 검색 페이지 호출
    const searchUrl = `https://www.yes24.com/Product/Search?domain=BOOK&query=${query}`;
    const searchRes = await fetch(searchUrl, { headers });
    const searchHtml = await searchRes.text();

    // 실제 도서 검색 결과 상품 번호 추출 (data-goods-no 속성 우선 탐색)
    const goodsNoMatches = [...searchHtml.matchAll(/data-goods-no="(\d+)"/g)];
    const hrefMatches = [...searchHtml.matchAll(/\/Product\/Goods\/(\d+)/g)];
    const rawIds = goodsNoMatches.length > 0
      ? goodsNoMatches.map((m) => m[1])
      : hrefMatches.map((m) => m[1]);

    const candidateIds = [...new Set(rawIds)].slice(0, 4);
    if (candidateIds.length === 0) return '';

    for (const goodsId of candidateIds) {
      // 예스24 3D 미리보기 및 책등 이미지 표준 URL 후보군
      const spineCandidates = [
        `https://image.yes24.com/goods/${goodsId}/B/L`,
        `https://image.yes24.com/goods/${goodsId}/B/XL`,
        `https://image.yes24.com/goods/${goodsId}/S/L`
      ];

      for (const testUrl of spineCandidates) {
        const check = await fetch(testUrl, { method: 'GET', headers });
        const contentType = check.headers.get('content-type') || '';
        // 예스24는 없는 이미지 요청 시 200 OK와 함께 아주 작은 1x1 빈 gif/png(1KB 미만)를 줄 때가 있으므로 용량도 체크
        if (check.ok && contentType.startsWith('image/')) {
          const buf = await check.arrayBuffer();
          if (buf.byteLength > 1500) {
            return testUrl;
          }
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

  // 0. 예스24 이미지 핫링크 차단 우회 프록시 (?img=URL)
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
        cover: book.thumbnail || ''
      }));

      return res.status(200).json({ items });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  // 2. 선택한 책을 노션 DB에 자동 등록 (예스24 책등 탐색 포함)
  if (req.method === 'POST') {
    try {
      const { title, author, publisher, pages, cover, status } = req.body;
      const today = new Date().toISOString().split('T')[0];

      const autoSpineUrl = await fetchYes24Spine(title, author);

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
      // 예스24 이미지인 경우 핫링크 차단을 피하기 위해 자체 프록시 경로로 변환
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
