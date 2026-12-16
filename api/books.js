const { Client } = require('@notionhq/client');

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
  return height >= width * 2.0;
}

// ISBN 기반 알라딘 상세 규격에서 정확한 총 페이지 수 추출 + 예스24 책등·고화질 표지 추출
async function fetchBookDetails(title, author, daumUrl, fallbackCover, isbn) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept-Language': 'ko-KR,ko;q=0.9'
  };

  let goodsId = '';
  let autoPages = 0;
  let spineUrl = '';
  let highResCover = fallbackCover || '';

  // 카카오 API isbn은 "ISBN10 ISBN13" 형태이므로 13자리 ISBN 우선 추출
  const isbnList = (isbn || '').trim().split(/\s+/).filter(Boolean);
  const isbn13 = isbnList.find((code) => code.length === 13) || isbnList[0] || '';

  try {
    // 1. 알라딘 모바일 상품 상세페이지(ISBN 직접 조회)에서 도서 규격 영역의 정확한 페이지 수 추출
    if (isbn13) {
      const aladinUrl = `https://www.aladin.co.kr/m/mproduct.aspx?ISBN=${isbn13}`;
      const aladinRes = await fetch(aladinUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
        }
      });
      const aladinHtml = await aladinRes.text();

      // 알라딘 도서 사양 표기 패턴 우선 매칭 (예: "268쪽 | 348g | 135*200mm" 또는 "580쪽")
      const specMatch = aladinHtml.match(/(\d{2,4})\s*쪽\s*\|\s*\d+g/) ||
                        aladinHtml.match(/(\d{2,4})\s*쪽\s*\|/) ||
                        aladinHtml.match(/class="[^"]*info[^"]*"[^>]*>[^<]*?(\d{2,4})\s*쪽/);
      if (specMatch && specMatch[1]) {
        autoPages = Number(specMatch[1]);
      }
    }

    // 2. 카카오 다음 책 상세페이지에서 예스24 상품번호(goodsId) 추출
    if (daumUrl) {
      const daumRes = await fetch(daumUrl, { headers });
      const daumHtml = await daumRes.text();

      const yesMatch = daumHtml.match(/yes24\.com\/Product\/Goods\/(\d+)/i) ||
                       daumHtml.match(/GoodsNo=(\d+)/i);
      if (yesMatch && yesMatch[1]) {
        goodsId = yesMatch[1];
      }
    }

    // 3. 다음 상세페이지에서 못 찾았을 경우 다음 웹검색(ISBN 또는 제목+저자)으로 예스24 상품번호 추출
    if (!goodsId) {
      const cleanTitle = title.replace(/\([^)]*\)/g, '').trim();
      const searchKeyword = isbn13 ? `site:yes24.com/Product/Goods ${isbn13}` : `site:yes24.com/Product/Goods ${cleanTitle} ${author}`;
      const searchRes = await fetch(`https://search.daum.net/search?w=web&q=${encodeURIComponent(searchKeyword)}`, { headers });
      const searchHtml = await searchRes.text();

      const webMatch = searchHtml.match(/yes24\.com\/Product\/Goods\/(\d+)/i);
      if (webMatch && webMatch[1]) {
        goodsId = webMatch[1];
      }
    }

    // 4. goodsId가 확보되면 실제 책등(/SIDE/XL, /SIDE/L) 및 고화질 표지(/XL) 검증
    if (goodsId) {
      const spineCandidates = [
        `https://image.yes24.com/goods/${goodsId}/SIDE/XL`,
        `https://image.yes24.com/goods/${goodsId}/SIDE/L`
      ];

      for (const candidate of spineCandidates) {
        const imgCheck = await fetch(candidate, {
          method: 'GET',
          headers: { ...headers, 'Referer': 'https://www.yes24.com/' }
        });

        const contentType = imgCheck.headers.get('content-type') || '';
        if (imgCheck.ok && contentType.startsWith('image/')) {
          const buffer = Buffer.from(await imgCheck.arrayBuffer());
          if (buffer.length > 1000 && isSpineAspectRatio(buffer)) {
            spineUrl = candidate;
            break;
          }
        }
      }

      const xlCover = `https://image.yes24.com/goods/${goodsId}/XL`;
      const coverCheck = await fetch(xlCover, {
        method: 'HEAD',
        headers: { ...headers, 'Referer': 'https://www.yes24.com/' }
      });
      if (coverCheck.ok) {
        highResCover = xlCover;
      }
    }
  } catch (e) {}

  return { spineUrl, autoPages, highResCover };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    // 0. 예스24 이미지 핫링크 차단 우회 프록시
    if (req.method === 'GET' && req.query.img) {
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
    }

    const notion = new Client({ auth: process.env.NOTION_API_KEY });
    const databaseId = process.env.NOTION_DATABASE_ID;
    const kakaoKey = process.env.KAKAO_REST_API_KEY;

    // 1. 카카오 책 검색 API 요청 (?q=검색어) — isbn 포함 반환
    if (req.method === 'GET' && req.query.q) {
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
        url: book.url || '',
        isbn: book.isbn || ''
      }));

      return res.status(200).json({ items });
    }

    // 2. 선택한 책을 노션 DB에 자동 등록
    if (req.method === 'POST') {
      const { title, author, publisher, pages, cover, url, isbn, status } = req.body;
      const today = new Date().toISOString().split('T')[0];

      const { spineUrl, autoPages, highResCover } = await fetchBookDetails(title, author, url, cover, isbn);
      const finalPages = Number(pages) > 0 ? Number(pages) : autoPages;
      const finalCover = highResCover || cover;

      const properties = {
        '책 제목': { title: [{ text: { content: title } }] },
        '저자': { rich_text: [{ text: { content: author || '' } }] },
        '총 페이지': { number: finalPages },
        '현황': { status: { name: status || '완료' } }
      };

      if (publisher) {
        properties['출판사'] = { select: { name: publisher } };
      }

      if (status === '완료' || status === '완독') {
        properties['완독일'] = { date: { start: today } };
      }

      if (finalCover) {
        properties['책 표지'] = {
          files: [{ name: 'cover.jpg', type: 'external', external: { url: finalCover } }]
        };
      }

      if (spineUrl) {
        properties['책등 이미지'] = {
          files: [{ name: 'spine.jpg', type: 'external', external: { url: spineUrl } }]
        };
      }

      const pagePayload = {
        parent: { database_id: databaseId },
        properties
      };

      if (finalCover) {
        pagePayload.cover = {
          type: 'external',
          external: { url: finalCover }
        };
      }

      const created = await notion.pages.create(pagePayload);

      return res.status(200).json({
        success: true,
        id: created.id,
        spineFound: !!spineUrl,
        pages: finalPages
      });
    }

    // 3. 기본 책장 목록 불러오기 (GET)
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
