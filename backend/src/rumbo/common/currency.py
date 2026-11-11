"""ISO 4217 alphabetic currency codes accepted by the API.

Source: the active code table of ISO 4217 as published by the maintenance agency (SIX Group,
`list-one.xml`, publication 2026-09-17), cross-checked against the "ISO 4217" table on Wikipedia
(active codes as of 1 January 2026). Withdrawn codes (ANG, BGN, CUC, SLL, ZWL) are excluded.
Re-check this list when ISO 4217 publishes an amendment.

Only the code is checked, not the currency's details (exponent, name). XXX ("no currency") and
XTS ("testing") are active ISO codes but not currencies, so they are excluded on purpose.
"""

ISO_4217_ACTIVE_CODES = frozenset(
    """
    AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BHD BIF BMD BND BOB BOV BRL BSD BTN BWP
    BYN BZD CAD CDF CHE CHF CHW CLF CLP CNY COP COU CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN
    ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK
    JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD
    MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP
    PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP
    SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD USN UYI UYU UYW UZS VED VES VND VUV
    WST XAD XAF XAG XAU XBA XBB XBC XBD XCD XCG XDR XOF XPD XPF XPT XSU XUA YER ZAR
    ZMW ZWG
    """.split()
)
