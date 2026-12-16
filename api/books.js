const { Client } = require('@notionhq/client');

// 예스24에서 도서명으로 상품 ID를 찾아 책등 이미지 URL 추출 및 유효성 검사
async function fetchYes24Spine(title, author) {
  try {
    const query = encodeURIComponent(`${title} ${author}`.trim());
    const searchUrl = `https://www.yes24.com/Product/Search?domain=BOOK&query=${query}`;
    const res = await fetch(searchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    const html = await res.text();

    // 검색 결과 첫 번째 도서의 Goods ID 추출 (예: /Product/Goods/12345678)
    const match = html.match(/\/Product\/Goods\/(\d+)/);
    if (!match) return '';

    const goodsId = match[1];
    // 예스24 책등(Back/Spine) 이미지 표준 경로 확인
    const spineCandidates = [
      `https://image.yes24.com/goods/${goodsId}/B/L`,
      `https://image.yes24.com/momo/TopCate0001/MidCate001/${goodsId}_B.jpg`
    ];

    for (const url of spineCandidates) {
      const imgCheck = await fetch(url, { method: 'HEAD' });
      if (imgCheck.ok && imgCheck.headers.get('content-type')?.startsWith('image/')) {
        return url;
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

      // 예스24 책등 이미지 자동 탐색 (실패 시 빈 문자열 반환 -> 그래픽 책등으로 대체됨)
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

      return res.status(200).json({ success: true, id: created.id });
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
      const spineImg = spineFiles[0]?.file?.url || spineFiles[0]?.external?.url || '';

      const coverFiles = props['책 표지']?.files || [];
      const coverImg = coverFiles[0]?.file?.url || coverFiles[0]?.external?.url || '';

      return { id: page.id, url: page.url, title, author, publisher, year, pages, status, spineImg, coverImg };
    });

    return res.status(200).json({ books });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};
