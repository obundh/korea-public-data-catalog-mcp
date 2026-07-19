export type RedtableSourceId =
  | "redtable-busan-7beach"
  | "redtable-busan-food"
  | "redtable-gwangju"
  | "redtable-gyeongnam-mice"
  | "redtable-gyeongnam"
  | "redtable-incheon"
  | "redtable-jeonnam"
  | "redtable-seoul";

export interface RedtableExpectedOperation {
  path: `/api/${string}`;
  title: string;
  description: string;
  documentation_operation_number: string;
  documentation_callback_url_override?: string;
  response_field_names: readonly string[];
}

export interface RedtablePortalContract {
  source_id: RedtableSourceId;
  slug: string;
  provider: string;
  service_title: string;
  service_description: string;
  landing_url: `https://${string}/`;
  documentation_url: `https://${string}.pdf`;
  documentation_sha256: string;
  data_go_alias: {
    public_data_id: string;
    landing_url: `https://www.data.go.kr/data/${string}/openapi.do`;
  };
  expected_operation_count: number;
  operations: readonly RedtableExpectedOperation[];
}

export const REDTABLE_REQUEST_FIELDS = [
  { name: "serviceKey", required: true },
  { name: "pageNo", required: false },
] as const;

const ENVELOPE = [
  "pageNo",
  "numOfRows",
  "totalCount",
  "resultCode",
  "resultMsg",
] as const;

const LEGACY_MENU = [
  "MENU_ID",
  "MENU_NM",
  "MENU_PRICE",
  "SPCLT_MENU_YN",
  "SPCLT_MENU_NM",
  "SPCLT_MENU_OGN_URL",
  "AREA_NM",
  "RSTR_ID",
  "RSTR_NM",
  ...ENVELOPE,
] as const;

const LEGACY_MENU_DESCRIPTION = [
  "MENU_ID",
  "MENU_NM",
  "MENU_DSCRN",
  "MENU_CTGRY_LCLAS_NM",
  "MENU_CTGRY_SCLAS_NM",
  "RSTR_ID",
  "RSTR_NM",
  "AREA_NM",
  ...ENVELOPE,
] as const;

const LEGACY_FOOD_IMAGE = [
  "RSTR_ID",
  "RSTR_NM",
  "AREA_NM",
  "MENU_ID",
  "FOOD_IMG_URL",
  ...ENVELOPE,
] as const;

const LEGACY_RESTAURANT_IMAGE = [
  "RSTR_ID",
  "RSTR_NM",
  "AREA_NM",
  "RSTR_IMG_URL",
  ...ENVELOPE,
] as const;

const LEGACY_RESTAURANT_BASIC = [
  "RSTR_ID",
  "RSTR_NM",
  "RSTR_RDNMADR",
  "RSTR_LNNO_ADRES",
  "RSTR_LA",
  "RSTR_LO",
  "RSTR_TELNO",
  "BSNS_STATM_BZCND_NM",
  "BSNS_LCNC_NM",
  "RSTR_INTRCN_CONT",
  ...ENVELOPE,
] as const;

const LEGACY_RESTAURANT_OPERATION = [
  "RSTR_ID",
  "RSTR_NM",
  "AREA_NM",
  "PRDL_SEAT_CNT",
  "SEAT_CNT",
  "PRKG_POS_YN",
  "WIFI_OFR_YN",
  "DCRN_YN",
  "PET_ENTRN_POSBL_YN",
  "FGGG_MENU_OFR_YN",
  "TLROM_INFO_CN",
  "RESTDY_INFO_CN",
  "BSNS_TM_CN",
  "HMDLV_SALE_YN",
  "DSBR_CVNTL_YN",
  "DELV_SRVIC_YN",
  "RSRV_MTHD_NM",
  "ONLINE_RSRV_INFO_CN",
  "HMPG_URL",
  "CRCMF_LDMARK_NM",
  "CRCMF_LDMARK_LA",
  "CRCMF_LDMARK_LO",
  "CRCMF_LDMARK_DIST",
  "KIOSK_YN",
  "MB_PMAMT_YN",
  "SMORDER_YN",
  "REPRSNT_MENU_NM",
  ...ENVELOPE,
] as const;

const LEGACY_RESTAURANT_QUALITY = [
  "RSTR_ID",
  "RSTR_NM",
  "AREA_NM",
  "AWARD_INFO_DSCRN",
  "RTI_IDEX",
  "ONLINE_CONV_PRGS_YN",
  "ACCPN_STTUS_IDEX",
  "RTNG",
  "TRPDVSR_GRAD",
  "CTRIP_GRAD",
  "NAVER_GRAD",
  ...ENVELOPE,
] as const;

function legacyRestaurantOperations(): RedtableExpectedOperation[] {
  return [
    ["/api/menu/korean", "메뉴정보 한국어", "메뉴정보 한국어 조회", "9", LEGACY_MENU],
    ["/api/menu/eng", "메뉴정보 영어", "메뉴정보 영어 조회", "7", LEGACY_MENU],
    ["/api/menu/jpnse", "메뉴정보 일본어", "메뉴정보 일본어 조회", "8", LEGACY_MENU],
    ["/api/menu/chchr", "메뉴정보 중국어", "메뉴정보 중국어 조회", "6", LEGACY_MENU],
    ["/api/food/img", "음식이미지정보", "음식이미지정보 조회", "1", LEGACY_FOOD_IMAGE],
    [
      "/api/menu-dscrn/korean",
      "메뉴설명정보 한국어",
      "메뉴설명정보 한국어 조회",
      "5",
      LEGACY_MENU_DESCRIPTION,
    ],
    [
      "/api/menu-dscrn/chchr",
      "메뉴설명정보 중국어",
      "메뉴설명정보 중국어 조회",
      "2",
      LEGACY_MENU_DESCRIPTION,
    ],
    [
      "/api/menu-dscrn/eng",
      "메뉴설명정보 영어",
      "메뉴설명정보 영어 조회",
      "3",
      LEGACY_MENU_DESCRIPTION,
    ],
    [
      "/api/menu-dscrn/jpnse",
      "메뉴설명정보 일본어",
      "메뉴설명정보 일본어 조회",
      "4",
      LEGACY_MENU_DESCRIPTION,
    ],
    [
      "/api/rstr/img",
      "식당이미지정보",
      "식당이미지정보 조회",
      "10",
      LEGACY_RESTAURANT_IMAGE,
    ],
    [
      "/api/rstr",
      "식당기본정보",
      "식당기본정보 조회",
      "11",
      LEGACY_RESTAURANT_BASIC,
    ],
    [
      "/api/rstr/oprt",
      "식당운영정보",
      "식당운영정보 조회",
      "12",
      LEGACY_RESTAURANT_OPERATION,
    ],
    [
      "/api/rstr/qlt",
      "식당품질정보",
      "식당품질정보 조회",
      "13",
      LEGACY_RESTAURANT_QUALITY,
    ],
  ].map(([path, title, description, number, fields]) => ({
    path: path as `/api/${string}`,
    title: title as string,
    description: description as string,
    documentation_operation_number: number as string,
    response_field_names: fields as readonly string[],
  }));
}

const MICE_MENU = [
  "MENU_ID",
  "MENU_NM",
  "MENU_PRICE",
  "SPCLT_MENU_YN",
  "SPCLT_MENU_NM",
  "SPCLT_MENU_OGN_URL",
  "AREA_NM",
  "FCLTY_ID",
  "FCLTY_NM",
  ...ENVELOPE,
] as const;

const MICE_MENU_DESCRIPTION = [
  "MENU_ID",
  "MENU_NM",
  "MENU_DSCRN",
  "MENU_CTGRY_LCLAS_NM",
  "MENU_CTGRY_SCLAS_NM",
  "FCLTY_ID",
  "FCLTY_NM",
  "AREA_NM",
  ...ENVELOPE,
] as const;

const MICE_FOOD_IMAGE = [
  "FCLTY_ID",
  "FCLTY_NM",
  "AREA_NM",
  "MENU_ID",
  "FOOD_IMG_URL",
  ...ENVELOPE,
] as const;

const MICE_FACILITY_IMAGE = [
  "FCLTY_ID",
  "FCLTY_NM",
  "AREA_NM",
  "FCLTY_IMG_URL",
  ...ENVELOPE,
] as const;

const MICE_FACILITY_BASIC = [
  "FCLTY_ID",
  "FCLTY_NM",
  "FCLTY_CLSF_NM",
  "FCLTY_RDNMADR",
  "FCLTY_LNNO_ADRES",
  "FCLTY_LA",
  "FCLTY_LO",
  "FCLTY_TELNO",
  "BSNS_STATM_BZCND_NM",
  "BSNS_LCNC_NM",
  "FCLTY_INTRCN_CONT",
  ...ENVELOPE,
] as const;

const MICE_FACILITY_OPERATION = [
  "FCLTY_ID",
  "FCLTY_NM",
  "FCLTY_CLSF_NM",
  "AREA_NM",
  "PRDL_SEAT_CNT",
  "SEAT_CNT",
  "PRKG_POS_YN",
  "WIFI_OFR_YN",
  "DCRN_YN",
  "PET_ENTRN_POSBL_YN",
  "FGGG_MENU_OFR_YN",
  "TLROM_INFO_CN",
  "RESTDY_INFO_CN",
  "BSNS_TM_CN",
  "HMDLV_SALE_YN",
  "DSBR_CVNTL_YN",
  "DELV_SRVIC_YN",
  "RSRV_MTHD_NM",
  "ONLINE_RSRV_INFO_CN",
  "HMPG_URL",
  "CRCMF_LDMARK_NM",
  "CRCMF_LDMARK_LA",
  "CRCMF_LDMARK_LO",
  "CRCMF_LDMARK_DIST",
  "KIOSK_YN",
  "MB_PMAMT_YN",
  "SMORDER_YN",
  "REPRSNT_MENU_NM",
  "ROOM_CNT",
  "ROOM_NM",
  "AR_INFO_CN",
  "MAX_ACCPN_NMPR",
  "MTING_POSBL_YN",
  "MTING_MCMTR_NM",
  "SRVIC_LANG_NM",
  "FOOD_PROVD_POSBL_YN",
  ...ENVELOPE,
] as const;

const MICE_FACILITY_QUALITY = [
  "FCLTY_ID",
  "FCLTY_NM",
  "AREA_NM",
  "AWARD_INFO_DSCRN",
  "RTI_IDEX",
  "ONLINE_CONV_PRGS_YN",
  "ACCPN_STTUS_IDEX",
  "RTNG",
  "TRPDVSR_GRAD",
  "CTRIP_GRAD",
  "NAVER_GRAD",
  ...ENVELOPE,
] as const;

const MICE_MENU_IMAGE = [
  "FCLTY_ID",
  "FCLTY_NM",
  "AREA_NM",
  "MENU_IMG_URL",
  ...ENVELOPE,
] as const;

function miceOperations(): RedtableExpectedOperation[] {
  const operations: RedtableExpectedOperation[] = [
    { path: "/api/menu/korean", title: "메뉴정보 한국어", description: "메뉴정보 한국어 조회", documentation_operation_number: "9", response_field_names: MICE_MENU },
    { path: "/api/menu/eng", title: "메뉴정보 영어", description: "메뉴정보 영어 조회", documentation_operation_number: "7", response_field_names: MICE_MENU },
    { path: "/api/menu/jpnse", title: "메뉴정보 일본어", description: "메뉴정보 일본어 조회", documentation_operation_number: "8", response_field_names: MICE_MENU },
    { path: "/api/menu/chchr", title: "메뉴정보 중국어", description: "메뉴정보 중국어 조회", documentation_operation_number: "6", response_field_names: MICE_MENU },
    { path: "/api/food/img", title: "음식이미지정보", description: "음식이미지정보 조회", documentation_operation_number: "1", response_field_names: MICE_FOOD_IMAGE },
    {
      path: "/api/menu-dscrn/korean",
      title: "메뉴설명정보 한국어",
      description: "메뉴설명정보 한국어 조회",
      documentation_operation_number: "5",
      documentation_callback_url_override: "https://busan-7beach.openapi.redtable.global/api/menu-dscrn/korean",
      response_field_names: MICE_MENU_DESCRIPTION,
    },
    {
      path: "/api/menu-dscrn/chchr",
      title: "메뉴설명정보 중국어",
      description: "메뉴설명정보 중국어 조회",
      documentation_operation_number: "2",
      documentation_callback_url_override: "http://gyeongnam-mice.openapi.redtable.global/api/menu-dscrn/chchr",
      response_field_names: MICE_MENU_DESCRIPTION,
    },
    { path: "/api/menu-dscrn/eng", title: "메뉴설명정보 영어", description: "메뉴설명정보 영어 조회", documentation_operation_number: "3", response_field_names: MICE_MENU_DESCRIPTION },
    {
      path: "/api/menu-dscrn/jpnse",
      title: "메뉴설명정보 일본어",
      description: "메뉴설명정보 일본어 조회",
      documentation_operation_number: "4",
      documentation_callback_url_override: "https://gyeongnam-mice.global/api/menu-dscrn/jpnse",
      response_field_names: MICE_MENU_DESCRIPTION,
    },
    { path: "/api/fclty/img", title: "시설 이미지정보", description: "시설 이미지정보 조회", documentation_operation_number: "10", response_field_names: MICE_FACILITY_IMAGE },
    { path: "/api/fclty", title: "시설 기본정보", description: "시설 기본정보 조회", documentation_operation_number: "11", response_field_names: MICE_FACILITY_BASIC },
    { path: "/api/fclty/qlt", title: "시설 품질정보", description: "시설 품질정보 조회", documentation_operation_number: "13", response_field_names: MICE_FACILITY_QUALITY },
    { path: "/api/fclty/oprt", title: "시설 운영정보", description: "시설 운영정보 조회", documentation_operation_number: "12", response_field_names: MICE_FACILITY_OPERATION },
    { path: "/api/menu/img", title: "메뉴판 이미지 정보", description: "메뉴판 이미지 정보 조회", documentation_operation_number: "14", response_field_names: MICE_MENU_IMAGE },
  ];
  return operations;
}

const MODERN_RESTAURANT_BASIC = [
  "RSTR_ID",
  "RSTR_NM",
  "BRNCH_NM",
  "ROAD_NM_ADDR",
  "LOTNO_ADDR",
  "RSTR_LAT",
  "RSTR_LOT",
  "RSTR_RPRS_TELNO",
  "BIZ_CRTFCT_BZSTAT_NM",
  "BIZ_LCPMT_NM",
  "RSTR_EXPLN_CN",
  ...ENVELOPE,
] as const;

const MODERN_RESTAURANT_OPERATION = [
  "RSTR_ID",
  "RSTR_NM",
  "BRNCH_NM",
  "RGN_NM",
  "PK_PSBLTY_YN",
  "WIFI_PVSN_YN",
  "DCRN_YN",
  "FRGNR_MENU_PVSN_YN",
  "TLROM_INFO_CN",
  "HLDY_INFO_CN",
  "BIZ_HR_CN",
  "DL_SRVC_YN",
  "ONLINE_RSVT_INFO_CN",
  "HMPG_URL",
  "CRCMF_LDMARK_NM",
  "CRCMF_LDMARK_LAT",
  "CRCMF_LDMARK_LOT",
  "CRCMF_LDMARK_DIST",
  "SMORDER_YN",
  "RPRS_MENU_NM",
  "RSTR_STTS",
  "RSTR_TAG",
  "AREA_INFO_CN",
  ...ENVELOPE,
] as const;

const MODERN_RESTAURANT_QUALITY = [
  "RSTR_ID",
  "RSTR_NM",
  "BRNCH_NM",
  "RGN_NM",
  "AWARD_INFO_EXPLN",
  "RTI_SCR",
  "ONLINE_CONV_PRGRS_YN",
  "ACPTN_STTS_SCR",
  "RATING_SCR",
  "TRPDVSR_EVL_SCR",
  "CTRIP_EVL_SCR",
  "NAVER_EVL_SCR",
  ...ENVELOPE,
] as const;

const MODERN_MENU = [
  "MENU_ID",
  "MENU_NM",
  "MENU_PRC",
  "SPCLT_MENU_YN",
  "SPCLT_MENU_NM",
  "SPCLT_MENU_ORGNL_URL",
  "RGN_NM",
  "RSTR_ID",
  "RSTR_NM",
  "BRNCH_NM",
  ...ENVELOPE,
] as const;

const MODERN_MENU_DESCRIPTION = [
  "MENU_ID",
  "MENU_NM",
  "MENU_EXPLN",
  "MENU_CTGRY_LCLSF_NM",
  "MENU_CTGRY_SCLSF_NM",
  "RSTR_ID",
  "RSTR_NM",
  "BRNCH_NM",
  "RGN_NM",
  ...ENVELOPE,
] as const;

function modernRestaurantOperations(): RedtableExpectedOperation[] {
  return [
    { path: "/api/menu/korean", title: "메뉴정보 한국어", description: "메뉴정보 한국어 조회", documentation_operation_number: "8", response_field_names: MODERN_MENU },
    { path: "/api/menu/eng", title: "메뉴정보 영어", description: "메뉴정보 영어 조회", documentation_operation_number: "10", response_field_names: MODERN_MENU },
    { path: "/api/menu/jpnse", title: "메뉴정보 일본어", description: "메뉴정보 일본어 조회", documentation_operation_number: "8", response_field_names: MODERN_MENU },
    { path: "/api/menu/chchr", title: "메뉴정보 중국어(간체)", description: "메뉴정보 중국어(간체) 조회", documentation_operation_number: "9", response_field_names: MODERN_MENU },
    { path: "/api/menu/taiwan", title: "메뉴정보 중국어(번체)", description: "메뉴정보 중국어(번체) 조회", documentation_operation_number: "12", response_field_names: MODERN_MENU },
    { path: "/api/rstr/korean", title: "매장기본정보 한국어", description: "매장기본정보 한국어 조회", documentation_operation_number: "1", response_field_names: MODERN_RESTAURANT_BASIC },
    { path: "/api/rstr/chchr", title: "매장기본정보 중국어(간체)", description: "매장기본정보 중국어(간체) 조회", documentation_operation_number: "2", response_field_names: MODERN_RESTAURANT_BASIC },
    { path: "/api/rstr/eng", title: "매장기본정보 영어", description: "매장기본정보 영어 조회", documentation_operation_number: "3", response_field_names: MODERN_RESTAURANT_BASIC },
    { path: "/api/rstr/jpnse", title: "매장기본정보 일본어", description: "매장기본정보 일본어 조회", documentation_operation_number: "4", response_field_names: MODERN_RESTAURANT_BASIC },
    { path: "/api/rstr/taiwan", title: "매장기본정보 중국어(번체)", description: "매장기본정보 중국어(번체) 조회", documentation_operation_number: "5", response_field_names: MODERN_RESTAURANT_BASIC },
    { path: "/api/rstr/oper", title: "매장운영정보", description: "매장운영정보 조회", documentation_operation_number: "6", response_field_names: MODERN_RESTAURANT_OPERATION },
    { path: "/api/rstr/qlt", title: "매장품질정보", description: "매장품질정보 조회", documentation_operation_number: "7", response_field_names: MODERN_RESTAURANT_QUALITY },
    { path: "/api/menu-expln/korean", title: "메뉴설명정보 한국어", description: "메뉴설명정보 한국어 조회", documentation_operation_number: "13", response_field_names: MODERN_MENU_DESCRIPTION },
    { path: "/api/menu-expln/chchr", title: "메뉴설명정보 중국어(간체)", description: "메뉴설명정보 중국어(간체) 조회", documentation_operation_number: "14", response_field_names: MODERN_MENU_DESCRIPTION },
    { path: "/api/menu-expln/eng", title: "메뉴설명정보 영어", description: "메뉴설명정보 영어 조회", documentation_operation_number: "15", response_field_names: MODERN_MENU_DESCRIPTION },
    { path: "/api/menu-expln/jpnse", title: "메뉴설명정보 일본어", description: "메뉴설명정보 일본어 조회", documentation_operation_number: "16", response_field_names: MODERN_MENU_DESCRIPTION },
    { path: "/api/menu-expln/taiwan", title: "메뉴설명정보 중국어(번체)", description: "메뉴설명정보 중국어(번체) 조회", documentation_operation_number: "17", response_field_names: MODERN_MENU_DESCRIPTION },
  ];
}

function portal(
  input: Omit<RedtablePortalContract, "expected_operation_count">,
): RedtablePortalContract {
  return { ...input, expected_operation_count: input.operations.length };
}

export const REDTABLE_PORTAL_CONTRACTS: readonly RedtablePortalContract[] = [
  portal({
    source_id: "redtable-busan-7beach",
    slug: "busan-7beach",
    provider: "부산관광공사",
    service_title: "부산 7beach 음식관광 데이터베이스 OPEN API",
    service_description: "부산 7beach 음식관광을 위한 음식이미지, 메뉴설명정보(중국어,영어, 일본어,한국어), 메뉴정보(중국어,영어,일본어,한국어), 식당 이미지, 기 본정보, 운영정보, 품질정보 를 제공하는 API 입니다",
    landing_url: "https://busan-7beach.openapi.redtable.global/",
    documentation_url: "https://busan-7beach.openapi.redtable.global/front/docs/openAPI_docs_busan-7beach.pdf",
    documentation_sha256: "b9985aa3b24800556e5534c2becfbdf8ed3f4a8fd115011ced3c63cac06a10a9",
    data_go_alias: { public_data_id: "15096651", landing_url: "https://www.data.go.kr/data/15096651/openapi.do" },
    operations: legacyRestaurantOperations(),
  }),
  portal({
    source_id: "redtable-busan-food",
    slug: "busan-food",
    provider: "부산관광공사",
    service_title: "부산 음식테마거리 데이터베이스 OPEN API",
    service_description: "부산 음식테마거리의 음식이미지, 메뉴설명정보(중국어,영어,일본어,한국어), 메뉴정보(중국어,영어,일본어,한국어), 식당 이미지, 기본정보, 운 영정보, 품질정보 를 제공하는 API 입니다.",
    landing_url: "https://busan-food.openapi.redtable.global/",
    documentation_url: "https://busan-food.openapi.redtable.global/front/docs/openAPI_docs_busan-food.pdf",
    documentation_sha256: "9a44a53499bb67d5d44e5f707e64c6d86b25129ec0fddbb506fab5b6d2f5416f",
    data_go_alias: { public_data_id: "15096646", landing_url: "https://www.data.go.kr/data/15096646/openapi.do" },
    operations: legacyRestaurantOperations(),
  }),
  portal({
    source_id: "redtable-gwangju",
    slug: "gwangju",
    provider: "광주광역시",
    service_title: "광주 대표 음식 정보 및 이미지 데이터베이스 OPEN API",
    service_description: "광주 대표 음식들의 음식이미지, 메뉴설명정보(중국어,영어,일본어,한국어), 메뉴정보(중국어,영어,일본어,한국어), 식당 이미지, 기본정보, 운영 정보, 품질정보 를 제공하는 API 입니다.",
    landing_url: "https://gwangju.openapi.redtable.global/",
    documentation_url: "https://gwangju.openapi.redtable.global/front/docs/openAPI_docs_gwangju.pdf",
    documentation_sha256: "660bf9aa4d316339d8a9e4132e0c3df84ecb09b7b21b9c878af3e16f061f0b29",
    data_go_alias: { public_data_id: "15096577", landing_url: "https://www.data.go.kr/data/15096577/openapi.do" },
    operations: legacyRestaurantOperations(),
  }),
  portal({
    source_id: "redtable-gyeongnam-mice",
    slug: "gyeongnam-mice",
    provider: "경남관광재단",
    service_title: "경남 MICE산업 활성화를 위한 관련 회의시설 DB OPEN API",
    service_description: "경남 MICE산업 활성화를 위한 관련 회의시설의 음식이미지, 메뉴판 이 미지, 메뉴설명정보(중국어,영어,일본어,한국어), 메뉴정보(중국어,영어, 일본어,한국어), 시설 이미지/기본정보/운영정보/품질정보 를 제공하는 API 입니다.",
    landing_url: "https://gyeongnam-mice.openapi.redtable.global/",
    documentation_url: "https://gyeongnam-mice.openapi.redtable.global/front/docs/openAPI_docs_gyeongnam-mice.pdf",
    documentation_sha256: "1031e38b77b7f7b9119e8199f421d8e7081cd3eb0806c9e5647d0fd5522951cc",
    data_go_alias: { public_data_id: "15097650", landing_url: "https://www.data.go.kr/data/15097650/openapi.do" },
    operations: miceOperations(),
  }),
  portal({
    source_id: "redtable-gyeongnam",
    slug: "gyeongnam",
    provider: "경남관광재단",
    service_title: "스마트관광서비스 제공을 위한 경남 우수음식점 DB OPEN API",
    service_description: "스마트관광서비스 제공을 위한 경남 우수음식점들의 음식이미지, 메뉴설 명정보(중국어,영어,일본어,한국어), 메뉴정보(중국어,영어,일본어,한국어), 식당 이미지, 기본정보, 운영정보, 품질정보 를 제공하는 API 입니 다.",
    landing_url: "https://gyeongnam.openapi.redtable.global/",
    documentation_url: "https://gyeongnam.openapi.redtable.global/front/docs/openAPI_docs_gyeongnam.pdf",
    documentation_sha256: "be7dc193ab514158c643e34e0cec0c649d73b637e2fdcc7c05407819ccce2a94",
    data_go_alias: { public_data_id: "15097647", landing_url: "https://www.data.go.kr/data/15097647/openapi.do" },
    operations: legacyRestaurantOperations(),
  }),
  portal({
    source_id: "redtable-incheon",
    slug: "incheon",
    provider: "인천관광공사",
    service_title: "관광분야 디지털 전환을 위한 인천 스마트음식관광 DB OPEN API",
    service_description: "인천 음식관광을 위한 메뉴설명정보(중국어,영어,일본어,한국어), 메뉴정보(중국어,영어,일본어,한국어), 매장기본정보(중국어, 영어, 일본어, 한국어), 운영정보, 품질정보 를 제공하는 API 입니다.",
    landing_url: "https://incheon.openapi.redtable.global/",
    documentation_url: "https://incheon.openapi.redtable.global/front/docs/openAPI_docs_incheon.pdf",
    documentation_sha256: "ca6808f123e5fe417bbe562fde1c8e899d75d23467a94ff5d02566e6cd3d39d3",
    data_go_alias: { public_data_id: "15109892", landing_url: "https://www.data.go.kr/data/15109892/openapi.do" },
    operations: modernRestaurantOperations(),
  }),
  portal({
    source_id: "redtable-jeonnam",
    slug: "jeonnam",
    provider: "전라남도청",
    service_title: "전남관광플랫폼(J-TaaS)의 음식관광 정보 확대를 위한 음식점 DB OPEN API",
    service_description: "전남 음식관광을 위한 메뉴설명정보(중국어,영어,일본어,한국어), 메뉴정보(중국어,영어,일본어,한국어), 매장기본정보(중국어, 영어, 일본어, 한국어), 운영정보, 품질정보 를 제공하는 API 입니다.",
    landing_url: "https://jeonnam.openapi.redtable.global/",
    documentation_url: "https://jeonnam.openapi.redtable.global/front/docs/openAPI_docs_jeonnam.pdf",
    documentation_sha256: "595104d446940d8ee59c3803e1155a17113a8fbe4792f152396fff639e4c5425",
    data_go_alias: { public_data_id: "15111780", landing_url: "https://www.data.go.kr/data/15111780/openapi.do" },
    operations: modernRestaurantOperations(),
  }),
  portal({
    source_id: "redtable-seoul",
    slug: "seoul",
    provider: "서울관광재단",
    service_title: "포스트코로나 이후의 관광객에게 현행화된 정보를 제공하기 위한 음식관광 데이터베이스 OPEN API",
    service_description: "음식관광을 위한 음식이미지, 메뉴설명정보(중국어,영어,일본어,한국어), 메뉴정보(중국어,영어,일본어,한국어), 식당 이미지, 기본정보, 운영정보, 품질정보 를 제공하는 API 입니다.",
    landing_url: "https://seoul.openapi.redtable.global/",
    documentation_url: "https://seoul.openapi.redtable.global/front/docs/openAPI_docs_seoul.pdf",
    documentation_sha256: "158b50303aaa978fe82f3d462afb0eab5a4f9b4478cf50828883856c78d2e1f4",
    data_go_alias: { public_data_id: "15097605", landing_url: "https://www.data.go.kr/data/15097605/openapi.do" },
    operations: legacyRestaurantOperations(),
  }),
] as const;

export const REDTABLE_EXPECTED_TOTAL_OPERATIONS = 113 as const;
