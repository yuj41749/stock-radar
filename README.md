# 📡 주식 레이더 — 국내 증시 대시보드

코스피·코스닥 **투자자별 수급**, **야간·해외 지수**, **거래대금 상위 종목과 주도섹터**,
**증시 일정**을 한 화면에서 보는 정적 웹 대시보드입니다.
서버 없이 GitHub Pages로 열리고, GitHub Actions가 하루 6번 데이터를 자동으로 갱신합니다.

- 사이트: `https://<사용자>.github.io/stock-radar/`
- 데이터: `data/market.json` (자동 생성)
- 수집기: `scripts/fetch_market_data.py` (파이썬 표준 라이브러리만 사용)

## 화면 구성

| 순서 | 섹션 | 내용 |
|---|---|---|
| 1 | 수급 동향 | 코스피·코스닥·선물 투자자별(개인/외국인/기관) 순매수 금액, 기관 세부(금융투자·연기금 등), 최근 10거래일 추이, 외국인·기관 순매수 상위 종목 |
| 2 | 시장종합·야간 | 코스피·코스닥·코스피200 선물, 원/달러·달러인덱스·VIX, 나스닥100 선물·S&P500 선물, 나스닥·S&P500·다우, 삼성전자·SK하이닉스 |
| 3 | 주도섹터 | 코스피/코스닥 거래대금 상위 종목, 상승률 4% 이상 필터, 업종별 등락, 테마별 묶음(구성 종목 펼치기) |
| 4 | 증시일정 | 이번 주/이번 달 국내외 경제지표·휴장일·선물옵션 만기·실적·공모주·배당, 미 연준 FOMC 일정 |

- 다크 모드가 기본이고 우측 상단 버튼으로 라이트 모드로 바꿀 수 있습니다(설정은 브라우저에 저장).
- 모바일(세로 화면)과 PC 모두에서 쓰기 좋게 반응형으로 만들었습니다.
- 우측 상단 ↻ 버튼을 누르면 `data/market.json`을 캐시 없이 다시 불러옵니다.

## 데이터 수집

```bash
python3 scripts/fetch_market_data.py           # data/market.json 생성/갱신
python3 scripts/fetch_market_data.py --out /tmp/x.json
```

네이버 증권 공개 API(`stock.naver.com`, `polling.finance.naver.com`)와
미국 연방준비제도 FOMC 일정 페이지(`federalreserve.gov`)에서 값을 가져옵니다.
`requests` 같은 외부 패키지 없이 표준 라이브러리(`urllib`)만 사용합니다.

- 각 섹션은 개별로 실패를 격리합니다. 한 엔드포인트가 막혀도 나머지는 정상 수집되고,
  실패한 항목은 `null`로 두고 `meta.errors`에 사유를 남깁니다.
- 값을 추측해서 채우지 않습니다. 데이터가 없으면 화면에 `—` 또는 안내 문구가 표시됩니다.

## 자동 갱신 (GitHub Actions)

자동 갱신 워크플로우 원본은 `ci/update-market.yml`에 있습니다.
GitHub는 저장소에 연결된 앱 토큰으로 `.github/workflows/` 파일을 올리는 것을 막는 경우가 있어,
저장소에는 이 위치로 보관했습니다. 아래 둘 중 하나로 켜면 됩니다.

**방법 A — GitHub 웹에서 파일 옮기기**
1. 저장소에서 `ci/update-market.yml`을 열고 **Raw → 전체 복사**
2. `Add file → Create new file` → 파일 이름 `.github/workflows/update-market.yml`
3. 복사한 내용을 붙여넣고 Commit

**방법 B — Actions 쓰기 권한이 있는 연결로 push**
```bash
mkdir -p .github/workflows
cp ci/update-market.yml .github/workflows/update-market.yml
git add .github/workflows/update-market.yml && git commit -m "ci: 자동 갱신" && git push
```

켜지면 평일 아래 시각(KST)에 수집기를 돌려 `data/market.json`을 커밋하고
GitHub Pages(`gh-pages` 브랜치)로 반영합니다. 워크플로우는 `main` 브랜치에 데이터를 커밋한 뒤
같은 내용을 `gh-pages`에도 반영하도록 되어 있습니다.

| KST | UTC cron |
|---|---|
| 08:00 (장전) | `0 23 * * 0-4` |
| 10:00 (장중) | `0 1 * * 1-5` |
| 13:00 (장중) | `0 4 * * 1-5` |
| 15:00 (장마감 직전) | `0 6 * * 1-5` |
| 16:00 (장마감 후) | `0 7 * * 1-5` |
| 21:00 (야간) | `0 12 * * 1-5` |

GitHub Actions의 스케줄은 서버 상황에 따라 몇 분~수십 분 늦게 실행될 수 있습니다.
저장소 **Settings → Actions → General** 에서 워크플로 권한이
`Read and write permissions`인지 확인하세요.

## GitHub Pages 설정

이 저장소는 `gh-pages` 브랜치를 배포 소스로 사용합니다(`/ (root)`).
`main` 브랜치는 소스, `gh-pages` 브랜치는 화면에 실제로 서비스되는 사본입니다.
Pages 설정은 저장소 **Settings → Pages**에서 확인할 수 있습니다.

## 폴더 구조

```
.
├── index.html                     # 화면
├── assets/
│   ├── styles.css                 # 다크/라이트 테마, 반응형 스타일
│   └── app.js                     # 데이터 렌더링 (의존성 없음)
├── data/
│   └── market.json                # 수집 결과 (자동 생성)
├── scripts/
│   └── fetch_market_data.py       # 데이터 수집기
├── ci/
│   └── update-market.yml          # 자동 갱신 워크플로우 원본 (아래 설명 참고)
└── .nojekyll
```

## 알려진 한계

- **실시간 시세가 아닙니다.** 무료 공개 데이터라 15~20분 지연이 있을 수 있고,
  갱신은 위 스케줄(하루 6회)에 맞춰 이뤄집니다. 장중 호가·체결을 보려면 증권사 HTS/MTS를 쓰세요.
- **외국인·기관 순매수 상위 종목의 금액은 표시하지 않습니다.** 네이버 증권 공개 API는
  순매수 *순위*만 제공하고 종목별 순매수 금액은 주지 않습니다. 순위·현재가·등락률·거래대금만 보여줍니다.
- 공개 API의 응답 형식이 바뀌면 수집기가 실패할 수 있습니다. 그때는 `meta.errors`와 Actions 로그를 확인하세요.
- 수집 대상 API는 비공식(웹에서 쓰는) 엔드포인트라 예고 없이 바뀔 수 있습니다.

## 면책

이 대시보드는 공개 데이터를 그대로 보여주는 정보 도구이며 **투자 권유가 아닙니다.**
투자 판단과 그 결과는 이용자 본인의 책임입니다. 거래 전 증권사 시세로 다시 확인하세요.
