/**
 * Países para el campo de teléfono de los formularios: `<país ISO><código telefónico>[:zonas horarias]`, separados por espacios. El país que va primero entre los que comparten código (+1, +7, +44…) es el que se
 * elige cuando alguien escribe un número completo. Los nombres no están aquí: la página los obtiene con `Intl.DisplayNames`. Las zonas salen de la base IANA (`zone.tab` y sus nombres antiguos, que algunos
 * navegadores todavía informan) y los códigos del plan E.164.
 */
export const PHONE_COUNTRIES =
  'US1:America/Adak,America/Anchorage,America/Atka,America/Boise,America/Chicago,America/Denver,America/Detroit,America/Fort_Wayne,America/Indiana/Indianapolis,America/Indiana/Knox,America/Indiana/Marengo,America/Indiana/Petersburg,America/Indiana/Tell_City,America/Indiana/Vevay,America/Indiana/Vincennes,America/Indiana/Winamac,America/Indianapolis,America/Juneau,America/Kentucky/Louisville,America/Kentucky/Monticello,America/Knox_IN,America/Los_Angeles,America/Louisville,America/Menominee,America/Metlakatla,America/New_York,America/Nome,America/North_Dakota/Beulah,America/North_Dakota/Center,America/North_Dakota/New_Salem,America/Phoenix,America/Shiprock,America/Sitka,America/Yakutat,Pacific/Honolulu,Pacific/Johnston ' +
  'AG1:America/Antigua AI1:America/Anguilla AS1:Pacific/Pago_Pago,Pacific/Samoa BB1:America/Barbados BM1:Atlantic/Bermuda BS1:America/Nassau ' +
  'CA1:America/Atikokan,America/Blanc-Sablon,America/Cambridge_Bay,America/Coral_Harbour,America/Creston,America/Dawson,America/Dawson_Creek,America/Edmonton,America/Fort_Nelson,America/Glace_Bay,America/Goose_Bay,America/Halifax,America/Inuvik,America/Iqaluit,America/Moncton,America/Montreal,America/Nipigon,America/Pangnirtung,America/Rainy_River,America/Rankin_Inlet,America/Regina,America/Resolute,America/St_Johns,America/Swift_Current,America/Thunder_Bay,America/Toronto,America/Vancouver,America/Whitehorse,America/Winnipeg,America/Yellowknife ' +
  'DM1:America/Dominica DO1:America/Santo_Domingo GD1:America/Grenada GU1:Pacific/Guam JM1:America/Jamaica KN1:America/St_Kitts KY1:America/Cayman LC1:America/St_Lucia MP1:Pacific/Saipan ' +
  'MS1:America/Montserrat PR1:America/Puerto_Rico SX1:America/Lower_Princes TC1:America/Grand_Turk TT1:America/Port_of_Spain VC1:America/St_Vincent VG1:America/Tortola ' +
  'VI1:America/St_Thomas,America/Virgin ' +
  'RU7:Asia/Anadyr,Asia/Barnaul,Asia/Chita,Asia/Irkutsk,Asia/Kamchatka,Asia/Khandyga,Asia/Krasnoyarsk,Asia/Magadan,Asia/Novokuznetsk,Asia/Novosibirsk,Asia/Omsk,Asia/Sakhalin,Asia/Srednekolymsk,Asia/Tomsk,Asia/Ust-Nera,Asia/Vladivostok,Asia/Yakutsk,Asia/Yekaterinburg,Europe/Astrakhan,Europe/Kaliningrad,Europe/Kirov,Europe/Moscow,Europe/Samara,Europe/Saratov,Europe/Ulyanovsk,Europe/Volgograd ' +
  'KZ7:Asia/Almaty,Asia/Aqtau,Asia/Aqtobe,Asia/Atyrau,Asia/Oral,Asia/Qostanay,Asia/Qyzylorda EG20:Africa/Cairo ZA27:Africa/Johannesburg GR30:Europe/Athens NL31:Europe/Amsterdam ' +
  'BE32:Europe/Brussels FR33:Europe/Paris ES34:Africa/Ceuta,Atlantic/Canary,Europe/Madrid HU36:Europe/Budapest IT39:Europe/Rome VA39:Europe/Vatican RO40:Europe/Bucharest CH41:Europe/Zurich ' +
  'AT43:Europe/Vienna GB44:Europe/Belfast,Europe/London GG44:Europe/Guernsey IM44:Europe/Isle_of_Man JE44:Europe/Jersey DK45:Europe/Copenhagen SE46:Europe/Stockholm NO47:Europe/Oslo ' +
  'SJ47:Arctic/Longyearbyen,Atlantic/Jan_Mayen PL48:Europe/Warsaw DE49:Europe/Berlin,Europe/Busingen PE51:America/Lima ' +
  'MX52:America/Bahia_Banderas,America/Cancun,America/Chihuahua,America/Ciudad_Juarez,America/Ensenada,America/Hermosillo,America/Matamoros,America/Mazatlan,America/Merida,America/Mexico_City,America/Monterrey,America/Ojinaga,America/Santa_Isabel,America/Tijuana ' +
  'CU53:America/Havana ' +
  'AR54:America/Argentina/Buenos_Aires,America/Argentina/Catamarca,America/Argentina/ComodRivadavia,America/Argentina/Cordoba,America/Argentina/Jujuy,America/Argentina/La_Rioja,America/Argentina/Mendoza,America/Argentina/Rio_Gallegos,America/Argentina/Salta,America/Argentina/San_Juan,America/Argentina/San_Luis,America/Argentina/Tucuman,America/Argentina/Ushuaia,America/Buenos_Aires,America/Catamarca,America/Cordoba,America/Jujuy,America/Mendoza,America/Rosario ' +
  'BR55:America/Araguaina,America/Bahia,America/Belem,America/Boa_Vista,America/Campo_Grande,America/Cuiaba,America/Eirunepe,America/Fortaleza,America/Maceio,America/Manaus,America/Noronha,America/Porto_Acre,America/Porto_Velho,America/Recife,America/Rio_Branco,America/Santarem,America/Sao_Paulo ' +
  'CL56:America/Coyhaique,America/Punta_Arenas,America/Santiago,Pacific/Easter CO57:America/Bogota VE58:America/Caracas MY60:Asia/Kuala_Lumpur,Asia/Kuching ' +
  'AU61:Antarctica/Macquarie,Australia/ACT,Australia/Adelaide,Australia/Brisbane,Australia/Broken_Hill,Australia/Canberra,Australia/Currie,Australia/Darwin,Australia/Eucla,Australia/Hobart,Australia/LHI,Australia/Lindeman,Australia/Lord_Howe,Australia/Melbourne,Australia/NSW,Australia/North,Australia/Perth,Australia/Queensland,Australia/South,Australia/Sydney,Australia/Tasmania,Australia/Victoria,Australia/West,Australia/Yancowinna ' +
  'CC61:Indian/Cocos CX61:Indian/Christmas ID62:Asia/Jakarta,Asia/Jayapura,Asia/Makassar,Asia/Pontianak,Asia/Ujung_Pandang PH63:Asia/Manila NZ64:Pacific/Auckland,Pacific/Chatham ' +
  'SG65:Asia/Singapore TH66:Asia/Bangkok JP81:Asia/Tokyo KR82:Asia/Seoul VN84:Asia/Ho_Chi_Minh,Asia/Saigon ' +
  'CN86:Asia/Chongqing,Asia/Chungking,Asia/Harbin,Asia/Kashgar,Asia/Shanghai,Asia/Urumqi TR90:Asia/Istanbul,Europe/Istanbul IN91:Asia/Calcutta,Asia/Kolkata PK92:Asia/Karachi ' +
  'AF93:Asia/Kabul LK94:Asia/Colombo MM95:Asia/Rangoon,Asia/Yangon IR98:Asia/Tehran SS211:Africa/Juba MA212:Africa/Casablanca EH212:Africa/El_Aaiun DZ213:Africa/Algiers TN216:Africa/Tunis ' +
  'LY218:Africa/Tripoli GM220:Africa/Banjul SN221:Africa/Dakar MR222:Africa/Nouakchott ML223:Africa/Bamako,Africa/Timbuktu GN224:Africa/Conakry CI225:Africa/Abidjan ' +
  'BF226:Africa/Ouagadougou NE227:Africa/Niamey TG228:Africa/Lome BJ229:Africa/Porto-Novo MU230:Indian/Mauritius LR231:Africa/Monrovia SL232:Africa/Freetown GH233:Africa/Accra ' +
  'NG234:Africa/Lagos TD235:Africa/Ndjamena CF236:Africa/Bangui CM237:Africa/Douala CV238:Atlantic/Cape_Verde ST239:Africa/Sao_Tome GQ240:Africa/Malabo GA241:Africa/Libreville ' +
  'CG242:Africa/Brazzaville CD243:Africa/Kinshasa,Africa/Lubumbashi AO244:Africa/Luanda GW245:Africa/Bissau IO246:Indian/Chagos SC248:Indian/Mahe SD249:Africa/Khartoum RW250:Africa/Kigali ' +
  'ET251:Africa/Addis_Ababa SO252:Africa/Mogadishu DJ253:Africa/Djibouti KE254:Africa/Nairobi TZ255:Africa/Dar_es_Salaam UG256:Africa/Kampala BI257:Africa/Bujumbura MZ258:Africa/Maputo ' +
  'ZM260:Africa/Lusaka MG261:Indian/Antananarivo RE262:Indian/Reunion YT262:Indian/Mayotte ZW263:Africa/Harare NA264:Africa/Windhoek MW265:Africa/Blantyre LS266:Africa/Maseru ' +
  'BW267:Africa/Gaborone SZ268:Africa/Mbabane KM269:Indian/Comoro SH290:Atlantic/St_Helena ER291:Africa/Asmara,Africa/Asmera AW297:America/Aruba FO298:Atlantic/Faeroe,Atlantic/Faroe ' +
  'GL299:America/Danmarkshavn,America/Godthab,America/Nuuk,America/Scoresbysund,America/Thule GI350:Europe/Gibraltar PT351:Atlantic/Azores,Atlantic/Madeira,Europe/Lisbon ' +
  'LU352:Europe/Luxembourg IE353:Europe/Dublin IS354:Atlantic/Reykjavik AL355:Europe/Tirane MT356:Europe/Malta CY357:Asia/Famagusta,Asia/Nicosia,Europe/Nicosia FI358:Europe/Helsinki ' +
  'AX358:Europe/Mariehamn BG359:Europe/Sofia LT370:Europe/Vilnius LV371:Europe/Riga EE372:Europe/Tallinn MD373:Europe/Chisinau,Europe/Tiraspol AM374:Asia/Yerevan BY375:Europe/Minsk ' +
  'AD376:Europe/Andorra MC377:Europe/Monaco SM378:Europe/San_Marino UA380:Europe/Kiev,Europe/Kyiv,Europe/Simferopol,Europe/Uzhgorod,Europe/Zaporozhye RS381:Europe/Belgrade ' +
  'ME382:Europe/Podgorica HR385:Europe/Zagreb SI386:Europe/Ljubljana BA387:Europe/Sarajevo MK389:Europe/Skopje CZ420:Europe/Prague SK421:Europe/Bratislava LI423:Europe/Vaduz ' +
  'FK500:Atlantic/Stanley BZ501:America/Belize GT502:America/Guatemala SV503:America/El_Salvador HN504:America/Tegucigalpa NI505:America/Managua CR506:America/Costa_Rica ' +
  'PA507:America/Panama PM508:America/Miquelon HT509:America/Port-au-Prince GP590:America/Guadeloupe BL590:America/St_Barthelemy MF590:America/Marigot BO591:America/La_Paz ' +
  'GY592:America/Guyana EC593:America/Guayaquil,Pacific/Galapagos GF594:America/Cayenne PY595:America/Asuncion MQ596:America/Martinique SR597:America/Paramaribo UY598:America/Montevideo ' +
  'CW599:America/Curacao BQ599:America/Kralendijk TL670:Asia/Dili NF672:Pacific/Norfolk BN673:Asia/Brunei NR674:Pacific/Nauru PG675:Pacific/Bougainville,Pacific/Port_Moresby ' +
  'TO676:Pacific/Tongatapu SB677:Pacific/Guadalcanal VU678:Pacific/Efate FJ679:Pacific/Fiji PW680:Pacific/Palau WF681:Pacific/Wallis CK682:Pacific/Rarotonga NU683:Pacific/Niue ' +
  'WS685:Pacific/Apia KI686:Pacific/Enderbury,Pacific/Kanton,Pacific/Kiritimati,Pacific/Tarawa NC687:Pacific/Noumea TV688:Pacific/Funafuti ' +
  'PF689:Pacific/Gambier,Pacific/Marquesas,Pacific/Tahiti TK690:Pacific/Fakaofo FM691:Pacific/Chuuk,Pacific/Kosrae,Pacific/Pohnpei,Pacific/Ponape,Pacific/Truk,Pacific/Yap ' +
  'MH692:Pacific/Kwajalein,Pacific/Majuro KP850:Asia/Pyongyang HK852:Asia/Hong_Kong MO853:Asia/Macao,Asia/Macau KH855:Asia/Phnom_Penh LA856:Asia/Vientiane BD880:Asia/Dacca,Asia/Dhaka ' +
  'TW886:Asia/Taipei MV960:Indian/Maldives LB961:Asia/Beirut JO962:Asia/Amman SY963:Asia/Damascus IQ964:Asia/Baghdad KW965:Asia/Kuwait SA966:Asia/Riyadh YE967:Asia/Aden OM968:Asia/Muscat ' +
  'PS970:Asia/Gaza,Asia/Hebron AE971:Asia/Dubai IL972:Asia/Jerusalem,Asia/Tel_Aviv BH973:Asia/Bahrain QA974:Asia/Qatar BT975:Asia/Thimbu,Asia/Thimphu ' +
  'MN976:Asia/Choibalsan,Asia/Hovd,Asia/Ulaanbaatar,Asia/Ulan_Bator NP977:Asia/Kathmandu,Asia/Katmandu TJ992:Asia/Dushanbe TM993:Asia/Ashgabat,Asia/Ashkhabad AZ994:Asia/Baku ' +
  'GE995:Asia/Tbilisi KG996:Asia/Bishkek UZ998:Asia/Samarkand,Asia/Tashkent XK383';
