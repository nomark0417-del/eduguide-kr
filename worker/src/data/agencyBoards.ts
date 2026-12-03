import { AGENCIES } from '../../../web/src/data/agencies';
import type { Agency } from '../../../web/src/types/guideline';

export interface AgencyWithBoards extends Agency {
  boardUrls: string[];
}

export const AGENCY_BOARD_URLS: Record<string, string[]> = {
  moe: [
    'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe',
    'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=333&m=0501&s=moe',
    'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=141&m=0301&s=moe',
    'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=193&m=020601&s=moe',
  ],
  seoul: [
    'https://buseo.sen.go.kr/buseo/bu05/user/bbs/BD_selectBbsList.do?q_bbsSn=1199',
    'https://buseo.sen.go.kr/buseo/bu05/user/bbs/BD_selectBbsList.do?q_bbsSn=1204',
    'https://buseo.sen.go.kr/buseo/bu01/user/bbs/BD_selectBbsList.do?q_bbsSn=1172',
  ],
  busan: [
    'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304',
    'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30146&bbsId=2285',
    'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30212&bbsId=2369',
    'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30227&bbsId=2392',
  ],
  daegu: [
    'https://www.dge.go.kr/main/na/ntt/selectNttList.do?mi=5265&bbsId=1062',
    'https://www.dge.go.kr/main/na/ntt/selectNttList.do?mi=5748&bbsId=1092',
    'https://www.dge.go.kr/main/na/ntt/selectNttList.do?mi=5711&bbsId=1080',
  ],
  incheon: [
    'https://www.ice.go.kr/ice/na/ntt/selectNttList.do?mi=11689&bbsId=1495',
    'https://www.ice.go.kr/ice/na/ntt/selectNttList.do?mi=10840&bbsId=1482',
    'https://www.ice.go.kr/ice/na/ntt/selectNttList.do?mi=11692&bbsId=1497',
    'https://www.ice.go.kr/ice/na/ntt/selectNttList.do?mi=11690&bbsId=1496',
  ],
  gwangju: [
    'https://gen.jge.go.kr/xboard/board.php?tbnum=193',
    'https://www.gen.go.kr/xboard/board.php?tbnum=542',
    'http://gen.jge.go.kr/opengen/xboard/board.php?tbnum=11',
  ],
  daejeon: [
    'https://www.dje.go.kr/boardCnts/list.do?boardID=10549&m=030605&s=dje',
    'https://www.dje.go.kr/boardCnts/list.do?boardID=10375&m=030609&s=dje',
    'https://www.dje.go.kr/boardCnts/list.do?boardID=46&m=030602&s=dje',
  ],
  ulsan: [
    'https://use.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1940',
    'https://use.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1913',
    'https://use.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1839',
    'https://use.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1933',
  ],
  sejong: [
    'https://www.sje.go.kr/sje/na/ntt/selectNttList.do?mi=52508&bbsId=118',
    'https://www.sje.go.kr/sje/na/ntt/selectNttList.do?mi=52629&bbsId=2001',
    'https://www.sje.go.kr/sje/na/ntt/selectNttList.do?bbsId=955&mi=52522',
    'https://www.sje.go.kr/sje/na/ntt/selectNttList.do?mi=52120&bbsId=104',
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
    'https://www.cbe.go.kr/cbe/na/ntt/selectNttList.do?mi=11456&bbsId=1770',
    'https://www.cbe.go.kr/cbe/na/ntt/selectNttList.do?mi=11522&bbsId=1712',
    'https://www.cbe.go.kr/cbe/na/ntt/selectNttList.do?mi=11798&bbsId=1723',
  ],
  chungnam: [
    'https://www.cne.go.kr/boardCnts/list.do?boardID=926&m=021603&s=cne',
    'https://www.cne.go.kr/boardCnts/list.do?boardID=11103&m=010404&s=cne',
    'https://www.cne.go.kr/boardCnts/list.do?boardID=20474&m=010102&s=cne',
  ],
  jeonbuk: [
    'https://www.jbe.go.kr/open/board/list.jbe?boardId=BBS_0000113&menuCd=DOM_000001001001006000',
    'https://www.jbe.go.kr/open/board/list.jbe?boardId=BBS_0000004',
    'https://www.jbe.go.kr/open/board/list.jbe?boardId=BBS_0000120',
  ],
  jeonnam: [
    'https://www.jge.go.kr/open/na/ntt/selectNttList.do?mi=554&bbsId=298',
    'https://www.jge.go.kr/main/na/ntt/selectNttList.do?mi=314&bbsId=140',
    'https://www.jge.go.kr/main/na/ntt/selectNttList.do?mi=1463&bbsId=627',
  ],
  gyeongbuk: [
    'https://www.gbe.kr/main/na/ntt/selectNttList.do?mi=3432&bbsId=1875',
    'https://www.gbe.kr/main/na/ntt/selectNttList.do?mi=3439&bbsId=1876',
    'https://www.gbe.kr/main/na/ntt/selectNttList.do?mi=3372&bbsId=1852',
    'https://www.gbe.kr/main/na/ntt/selectNttList.do?mi=11663&bbsId=3425',
  ],
  gyeongnam: [
    'https://www.gne.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1197',
    'https://www.gne.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1240',
    'https://www.gne.go.kr/user/bbs/BD_selectBbsList.do?q_bbsSn=1237',
  ],
  jeju: [
    'https://www.jje.go.kr/board/list.jje?boardId=BBS_0000077&menuCd=DOM_000000115016002000&contentsSid=1336',
    'https://www.jje.go.kr/board/list.jje?boardId=BBS_0000077&menuCd=DOM_000000115020000000&categoryCode1=B',
    'https://www.jje.go.kr/board/list.jje?boardId=BBS_0000095&menuCd=DOM_000000104001001000&contentsSid=115',
  ],
};

export const AGENCIES_WITH_BOARDS: AgencyWithBoards[] = AGENCIES.map((agency) => ({
  ...agency,
  boardUrls: AGENCY_BOARD_URLS[agency.id] ?? [agency.portalUrl],
}));
