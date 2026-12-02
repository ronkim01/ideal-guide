-- ============================================================
-- 단타 체크 칸 추가 (시간봉 · 진입 근거 · 감정 · 진입/청산 시각 · 청산 방식 · 각오한 손실)
-- Supabase 대시보드 > SQL Editor 에 붙여넣고 "Run" 하세요.
--
-- 기존 매매 기록은 지워지지 않습니다. 없는 칸만 새로 붙입니다.
-- 예전 기록은 이 칸들이 비어 있고, 통계의 '단타 분석'에서만 빠집니다.
-- ============================================================

alter table public.trades add column if not exists timeframe   text;     -- 시간봉 (1분·5분·15분·1시간·4시간)
alter table public.trades add column if not exists evidence    text[];   -- 진입 근거 (기준선 터치·매물대(POC)·RSI ...) — 개수가 근거 점수
alter table public.trades add column if not exists emotion     text;     -- 진입할 때 감정
alter table public.trades add column if not exists entry_time  time;     -- 진입 시각
alter table public.trades add column if not exists exit_time   time;     -- 청산 시각
alter table public.trades add column if not exists exit_type   text;     -- 청산 방식 (1차 익절·손절·시간 손절 ...)
alter table public.trades add column if not exists risk_amount numeric(16,4); -- 각오한 손실 = 계좌 × 최대 손실률 (실현 R의 분모)

-- Supabase가 새 칸을 인식하게 한다.
notify pgrst, 'reload schema';
