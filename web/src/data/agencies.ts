import type { Agency, AgencyRegion, GuidelineCategory, SourceChannel } from '../types/guideline';

export const AGENCIES: Agency[] = [
  {
    id: 'moe',
    name: '교육부',
    shortName: '교육부',
    region: '중앙',
    portalUrl: 'https://www.moe.go.kr',
  },
  {
    id: 'seoul',
    name: '서울특별시교육청',
    shortName: '서울교육청',
    region: '수도권',
    portalUrl: 'https://www.sen.go.kr',
  },
  {
    id: 'busan',
    name: '부산광역시교육청',
    shortName: '부산교육청',
    region: '영남',
    portalUrl: 'https://www.pen.go.kr',
  },
  {
    id: 'daegu',
    name: '대구광역시교육청',
    shortName: '대구교육청',
    region: '영남',
    portalUrl: 'https://www.dge.go.kr',
  },
  {
    id: 'incheon',
    name: '인천광역시교육청',
    shortName: '인천교육청',
    region: '수도권',
    portalUrl: 'https://www.ice.go.kr',
  },
  {
    id: 'gwangju',
    name: '광주광역시교육청',
    shortName: '광주교육청',
    region: '호남',
    portalUrl: 'https://www.gen.go.kr',
  },
  {
    id: 'daejeon',
    name: '대전광역시교육청',
    shortName: '대전교육청',
    region: '충청',
    portalUrl: 'https://www.dje.go.kr',
  },
  {
    id: 'ulsan',
    name: '울산광역시교육청',
    shortName: '울산교육청',
    region: '영남',
    portalUrl: 'https://use.go.kr',
  },
  {
    id: 'sejong',
    name: '세종특별자치시교육청',
    shortName: '세종교육청',
    region: '충청',
    portalUrl: 'https://www.sje.go.kr',
  },
  {
    id: 'gyeonggi',
    name: '경기도교육청',
    shortName: '경기교육청',
    region: '수도권',
    portalUrl: 'https://www.goe.go.kr',
  },
  {
    id: 'gangwon',
    name: '강원특별자치도교육청',
    shortName: '강원교육청',
    region: '강원·제주',
    portalUrl: 'https://www.gwe.go.kr',
  },
  {
    id: 'chungbuk',
    name: '충청북도교육청',
    shortName: '충북교육청',
    region: '충청',
    portalUrl: 'https://www.cbe.go.kr',
  },
  {
    id: 'chungnam',
    name: '충청남도교육청',
    shortName: '충남교육청',
    region: '충청',
    portalUrl: 'https://www.cne.go.kr',
  },
  {
    id: 'jeonbuk',
    name: '전북특별자치도교육청',
    shortName: '전북교육청',
    region: '호남',
    portalUrl: 'https://www.jbe.go.kr',
  },
  {
    id: 'jeonnam',
    name: '전라남도교육청',
    shortName: '전남교육청',
    region: '호남',
    portalUrl: 'https://www.jne.go.kr',
  },
  {
    id: 'gyeongbuk',
    name: '경상북도교육청',
    shortName: '경북교육청',
    region: '영남',
    portalUrl: 'https://www.gbe.kr',
  },
  {
    id: 'gyeongnam',
    name: '경상남도교육청',
    shortName: '경남교육청',
    region: '영남',
    portalUrl: 'https://www.gne.go.kr',
  },
  {
    id: 'jeju',
    name: '제주특별자치도교육청',
    shortName: '제주교육청',
    region: '강원·제주',
    portalUrl: 'https://www.jje.go.kr',
  },
];

export const AGENCY_MAP: Record<string, Agency> = Object.fromEntries(
  AGENCIES.map((agency) => [agency.id, agency])
);

export const AGENCY_REGIONS: AgencyRegion[] = [
  '중앙',
  '수도권',
  '충청',
  '호남',
  '영남',
  '강원·제주',
];

export const GUIDELINE_CATEGORIES: GuidelineCategory[] = [
  '학교회계·예산',
  '학원·교습소',
  '학사·교육과정',
  '인사·복무',
  '시설·안전',
  '감사·청렴',
  '정보공개·민원',
];

export const SOURCE_CHANNEL_LABELS: Record<SourceChannel, { label: string; badgeText: string; description: string }> = {
  agency_portal: {
    label: '교육청·교육부 공개 자료실',
    badgeText: '기관 공개자료실',
    description: '교육부 및 17개 시도교육청 공식 누리집(알림마당·자료실·업무매뉴얼) 공개 첨부파일',
  },
  open_go_kr_full: {
    label: '정보공개포털 원문공개',
    badgeText: 'open.go.kr 원문',
    description: '공공데이터포털 원문정보 목록 API 연동으로 즉시 열람 가능한 공개 결재문서',
  },
  open_go_kr_partial: {
    label: '정보공개포털 부분공개',
    badgeText: '부분공개(인증 필요)',
    description: '비공개·개인정보 마스킹 포함 원문으로 open.go.kr 로그인(공동·간편인증) 후 상세 열람',
  },
};

export function getAgencyById(id: string): Agency {
  return (
    AGENCY_MAP[id] ?? {
      id,
      name: id,
      shortName: id,
      region: '중앙',
      portalUrl: 'https://www.moe.go.kr',
    }
  );
}
