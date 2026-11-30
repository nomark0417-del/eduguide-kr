import { AGENCIES } from '../../../web/src/data/agencies';
import type { Agency } from '../../../web/src/types/guideline';

export interface AgencyWithBoards extends Agency {
  boardUrls: string[];
}

export const AGENCY_BOARD_URLS: Record<string, string[]> = {
  moe: [
    'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe',
    'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=333&m=0501&s=moe',
  ],
  seoul: [
    'https://buseo.sen.go.kr/buseo/bu05/user/bbs/BD_selectBbsList.do?q_bbsSn=1199',
    'https://buseo.sen.go.kr/buseo/bu01/user/bbs/BD_selectBbsList.do?q_bbsSn=1172',
  ],
  busan: [
    'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304',
    'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30146&bbsId=2285',
  ],
  daegu: [
    'https://www.dge.go.kr/main/na/ntt/selectNttList.do?mi=5186&bbsId=1031',
  ],
  incheon: [
    'https://www.ice.go.kr/ice/na/ntt/selectNttList.do?mi=11689&bbsId=1495',
    'https://www.ice.go.kr/ice/na/ntt/selectNttList.do?mi=10840&bbsId=1482',
  ],
  gwangju: [
    'http://gen.jge.go.kr/opengen/xboard/board.php?tbnum=11',
  ],
  daejeon: [
    'https://www.dje.go.kr/boardCnts/list.do?boardID=447&m=020705&s=dje',
    'https://www.dje.go.kr/boardCnts/list.do?boardID=1048&m=010203&s=dje',
  ],
  ulsan: [
    'https://use.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1940',
    'https://use.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1913',
  ],
  sejong: [
    'https://www.sje.go.kr/sje/na/ntt/selectNttList.do?mi=52508&bbsId=118',
    'https://www.sje.go.kr/sje/na/ntt/selectNttList.do?mi=52629&bbsId=2001',
  ],
  gyeonggi: [
    'https://www.goe.go.kr/goe/na/ntt/selectNttList.do?mi=10961&bbsId=2675',
    'https://www.goe.go.kr/goe/na/ntt/selectNttList.do?mi=10275&bbsId=1965',
    'https://www.goe.go.kr/goe/na/ntt/selectNttList.do?mi=10081&bbsId=1913',
  ],
  gangwon: [
    'https://www.gwe.go.kr/main/bbs/list.do?key=bTIzMDcyMTExOTg1NTA=',
    'https://www.gwe.go.kr/main/bbs/list.do?key=bTIzMDcyMTExOTkwNzI=',
    'https://www.gwe.go.kr/main/bbs/list.do?key=bTIzMDcyMTA1MjQxOTY=',
  ],
  chungbuk: [
    'https://www.cbe.go.kr/cbe/na/ntt/selectNttList.do?mi=11798&bbsId=1723',
    'https://www.cbe.go.kr/cbe/na/ntt/selectNttList.do?mi=11800&bbsId=1727',
  ],
  chungnam: [
    'https://www.cne.go.kr/boardCnts/list.do?boardID=20474&m=010102&s=cne',
  ],
  jeonbuk: [
    'https://www.jbe.go.kr/open/board/list.jbe?boardId=BBS_0000113&menuCd=DOM_000001001001006000',
  ],
  jeonnam: [
    'https://www.jge.go.kr/open/na/ntt/selectNttList.do?mi=554&bbsId=298',
    'https://www.jge.go.kr/main/na/ntt/selectNttList.do?mi=314&bbsId=140',
    'https://www.jge.go.kr/main/na/ntt/selectNttList.do?mi=1463&bbsId=627',
  ],
  gyeongbuk: [
    'https://www.gbe.kr/main/na/ntt/selectNttList.do?mi=3432&bbsId=1875',
    'https://www.gbe.kr/main/na/ntt/selectNttList.do?mi=3439&bbsId=1876',
  ],
  gyeongnam: [
    'https://www.gne.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1197',
  ],
  jeju: [
    'https://www.jje.go.kr/board/list.jje?boardId=BBS_0000018&menuCd=DOM_000000101013002000',
  ],
};

export const AGENCIES_WITH_BOARDS: AgencyWithBoards[] = AGENCIES.map((agency) => ({
  ...agency,
  boardUrls: AGENCY_BOARD_URLS[agency.id] ?? [agency.portalUrl],
}));
