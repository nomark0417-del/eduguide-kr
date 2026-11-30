import type { Agency, AgencyRegion, GuidelineCategory, SourceChannel } from '../types/guideline';

export const AGENCIES: Agency[] = [
  {
    id: 'moe',
    name: '교육부',
    shortName: '교육부',
    region: '중앙',
    portalUrl: 'https://www.moe.go.kr',
    resourceBoardUrl: 'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe',
  },
  {
    id: 'seoul',
    name: '서울특별시교육청',
    shortName: '서울교육청',
    region: '수도권',
    portalUrl: 'https://www.sen.go.kr',
    resourceBoardUrl: 'https://buseo.sen.go.kr/buseo/bu05/user/bbs/BD_selectBbsList.do?q_bbsSn=1199',
  },
  {
    id: 'busan',
    name: '부산광역시교육청',
    shortName: '부산교육청',
    region: '영남',
    portalUrl: 'https://www.pen.go.kr',
    resourceBoardUrl: 'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304',
  },
  {
    id: 'daegu',
    name: '대구광역시교육청',
    shortName: '대구교육청',
    region: '영남',
    portalUrl: 'https://www.dge.go.kr',
    resourceBoardUrl: 'https://www.dge.go.kr/main/na/ntt/selectNttList.do?mi=5265&bbsId=1062',
  },
  {
    id: 'incheon',
    name: '인천광역시교육청',
    shortName: '인천교육청',
    region: '수도권',
    portalUrl: 'https://www.ice.go.kr',
    resourceBoardUrl: 'https://www.ice.go.kr/ice/na/ntt/selectNttList.do?mi=11689&bbsId=1495',
  },
  {
    id: 'gwangju',
    name: '광주광역시교육청',
    shortName: '광주교육청',
    region: '호남',
    portalUrl: 'https://www.gen.go.kr',
    resourceBoardUrl: 'https://gen.jge.go.kr/xboard/board.php?tbnum=193',
  },
  {
    id: 'daejeon',
    name: '대전광역시교육청',
    shortName: '대전교육청',
    region: '충청',
    portalUrl: 'https://www.dje.go.kr',
    resourceBoardUrl: 'https://www.dje.go.kr/boardCnts/list.do?boardID=10549&m=030605&s=dje',
  },
  {
    id: 'ulsan',
    name: '울산광역시교육청',
    shortName: '울산교육청',
    region: '영남',
    portalUrl: 'https://use.go.kr',
    resourceBoardUrl: 'https://use.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1940',
  },
  {
    id: 'sejong',
    name: '세종특별자치시교육청',
    shortName: '세종교육청',
    region: '충청',
    portalUrl: 'https://www.sje.go.kr',
    resourceBoardUrl: 'https://www.sje.go.kr/sje/na/ntt/selectNttList.do?mi=52508&bbsId=118',
  },
  {
    id: 'gyeonggi',
    name: '경기도교육청',
    shortName: '경기교육청',
    region: '수도권',
    portalUrl: 'https://www.goe.go.kr',
    resourceBoardUrl: 'https://www.goe.go.kr/goe/na/ntt/selectNttList.do?mi=10961&bbsId=2675',
  },
  {
    id: 'gangwon',
    name: '강원특별자치도교육청',
    shortName: '강원교육청',
    region: '강원·제주',
    portalUrl: 'https://www.gwe.go.kr',
    resourceBoardUrl: 'https://www.gwe.go.kr/main/bbs/list.do?key=bTIzMDcyMTExOTg1NTA=',
  },
  {
    id: 'chungbuk',
    name: '충청북도교육청',
    shortName: '충북교육청',
    region: '충청',
    portalUrl: 'https://www.cbe.go.kr',
    resourceBoardUrl: 'https://www.cbe.go.kr/cbe/na/ntt/selectNttList.do?mi=11456&bbsId=1770',
  },
  {
    id: 'chungnam',
    name: '충청남도교육청',
    shortName: '충남교육청',
    region: '충청',
    portalUrl: 'https://www.cne.go.kr',
    resourceBoardUrl: 'https://www.cne.go.kr/boardCnts/list.do?boardID=926&m=021603&s=cne',
  },
  {
    id: 'jeonbuk',
    name: '전북특별자치도교육청',
    shortName: '전북교육청',
    region: '호남',
    portalUrl: 'https://www.jbe.go.kr',
    resourceBoardUrl: 'https://www.jbe.go.kr/open/board/list.jbe?boardId=BBS_0000113&menuCd=DOM_000001001001006000',
  },
  {
    id: 'jeonnam',
    name: '전라남도교육청',
    shortName: '전남교육청',
    region: '호남',
    portalUrl: 'https://www.jne.go.kr',
    resourceBoardUrl: 'https://www.jge.go.kr/open/na/ntt/selectNttList.do?mi=554&bbsId=298',
  },
  {
    id: 'gyeongbuk',
    name: '경상북도교육청',
    shortName: '경북교육청',
    region: '영남',
    portalUrl: 'https://www.gbe.kr',
    resourceBoardUrl: 'https://www.gbe.kr/main/na/ntt/selectNttList.do?mi=3432&bbsId=1875',
  },
  {
    id: 'gyeongnam',
    name: '경상남도교육청',
    shortName: '경남교육청',
    region: '영남',
    portalUrl: 'https://www.gne.go.kr',
    resourceBoardUrl: 'https://www.gne.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1197',
  },
  {
    id: 'jeju',
    name: '제주특별자치도교육청',
    shortName: '제주교육청',
    region: '강원·제주',
    portalUrl: 'https://www.jje.go.kr',
    resourceBoardUrl: 'https://www.jje.go.kr/board/list.jje?boardId=BBS_0000077&menuCd=DOM_000000115016002000&contentsSid=1336',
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
