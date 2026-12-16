const { Client } = require('@notionhq/client');

// ISBN 및 도서명 기반으로 실제 책등 이미지 탐색 (해외 IP 차단 없는 방식)
async function fetchBookSpine(title, author, isbn) {
  const cleanIsbn = (isbn || '').split(' ').pop().trim(); // 13자리 ISBN 추출

  // 1. 교보문고 & 예스24 책등 후보 URL 목록
  const candidates = [];
  if (cleanIsbn && cleanIsbn.length === 13) {
    // 교보문고 책등(Side) 이미지 표준 경로
    candidates.push(`https://contents.kyobobook.co.kr/pdt/${cleanIsbn}_B.jpg`);
    candidates.push(`https://image.kyobobook.co.kr/images/book/large/${cleanIsbn.slice(-3)}/l${cleanIsbn}_B.jpg`);
  }

  // 2. 알라딘 웹 검색(모바일/구버전 경량 페이지)에서 ItemId 추출 후 책등 확인
  try {
    const query = encodeURIComponent(cleanIsbn || title.replace(/\([^)]*\)/g, '').trim());
    const aladinRes = await fetch(`https://www.aladin.co.kr/m/msearch.aspx?SearchTarget=Book&SearchWord=${query}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
      }
    });
    const aladinHtml = await aladinRes.text();
    const itemMatch = aladinHtml.match(/ItemId=(\d+)/i);
    if (itemMatch && itemMatch[1]) {
      const itemId = itemMatch[1];
      // 알라딘 책등(Spine) 이미지 경로
      candidates.push(`https://image.aladin.co.kr/product/${itemId.slice(0, -2)}/${itemId.slice(-2)}/spine/${itemId}_1.jpg`);
    }
  } catch (e) {}

  // 후보 URL 중 실제 이미지가 존재하는 첫 번째 URL 반환
  for (const url of candidates) {
    try {
      const check = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      const contentType = check.headers.get('content-type') || '';
      if (check.ok && contentType.startsWith('image/')) {
        const buf = await check.arrayBuffer();
        if (buf.byteLength > 1500) {
          return url;
        }
      }
    } catch (e) {}
  }

  return '';
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // 이미지 핫링크 차단 우회 프록시
  if (req.method === 'GET' && req.query.img) {
    try {
      const imgRes = await fetch(req.query.img, {
        headers: {
          'Referer': 'https://www.aladin.co.kr/',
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
        isbn: book.isbn || ''
      }));

      return res.status(200).json({ items });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  }

  // 2. 선택한 책을 노션 DB에 자동 등록
  if (req.method === 'POST') {
    try {
      const { title, author, publisher, pages, cover, isbn, status } = req.body;
      const today = new Date().toISOString().split('T')[0];

      const autoSpineUrl = await fetchBookSpine(title, author, isbn);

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
      if (spineImg.includes('image.yes24.com') || spineImg.includes('image.aladin.co.kr')) {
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
