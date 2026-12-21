# Gatyusha Instructions for use and disclaimer

Effective date 2026-11-20 · Please read all the following terms in full before logging in

This "Usage Instructions and Disclaimer" (hereinafter referred to as "this statement") provides risk warnings and liability instructions for the use of Gatyusha. This software is designed to support learning, academic research, code review, and security verification of legal authorization. Please read carefully and fully understand the contents of each clause before use, especially the disclaimers, limitations of liability and prohibitive clauses marked in bold.

**When you actively confirm this statement on the login or first startup interface, it means that you confirm that you have read, understood and accepted the legally valid contents of this statement and do not conflict with the applicable open source license. Click records do not of course constitute a reliable electronic signature as required by law, and its evidential validity and legal effect are determined by applicable law.** If you do not agree, please stop accessing or using this software. **Users under the age of 18 must use it under the consent and guidance of their guardian.**

## Article 1 · Definitions and Open Source Licenses

This software (Gatyusha) is an open source program released based on GNU Affero General Public License v3.0 (AGPL-3.0-only). You may use, copy, modify and distribute the Software in accordance with this Agreement, including commercial use consistent with the terms of the Agreement. The corresponding source code obligations when distributing and providing modified versions through the network are subject to the specific provisions of the accompanying LICENSE; the applicable requirements for network interaction are found in Article 13 of the Agreement. The disclaimers and limitations of liability specified in Articles 15 and 16 of AGPLv3 shall also apply in accordance with their terms.

**This statement does not impose additional restrictions on the rights granted by AGPLv3, and does not modify the original license of third-party components and derivative content. In the event of a conflict, the relevant open source license terms shall take precedence.**

## Article 2 · Authorized use scope

This software may be used for programming and code learning, academic research, code review, and security testing and technical verification that you are legally entitled to conduct. It is recommended to give priority to learning and verifying technical principles in a self-built isolation environment.

**When involving other people or third-party systems, you should obtain explicit authorization in advance and strictly abide by the authorization purpose, identity, time, operation and data processing scope.** Self-deployment, access to source code, or configuration of tools does not constitute permission to test any target system. Your use must also comply with applicable laws and the prohibited conduct described in Article 4 of this Statement.

## Article 3 · Commercial Use and Licensing Compliance

AGPLv3 Use is not prohibited because the use has commercial purposes. Commercial use, copying, modification, distribution or providing modified versions through the network should still comply with the corresponding source code, copyright and license statement and other requirements in the applicable license.

**Commercial use shall not be considered a reason for exemption from open source obligations, nor shall this statement be construed to prohibit commercial use permitted by AGPLv3.** If you need additional rights or separate service support beyond the scope of the existing license, you can negotiate with the relevant rights holder; whether other licenses can be provided depends on the rights they actually own, and will not affect the rights you have obtained under AGPLv3.

## Article 4 · Prohibited Conduct

1. Unauthorized scanning, detection, utilization or attack on any website, online service, or network system owned by others or third parties is strictly prohibited;
2. It is strictly prohibited to use this software for unauthorized penetration testing, offensive and defensive confrontation, red and blue drills, or offensive operations in a production environment; authorized security testing and research should strictly abide by the scope of authorization, applicable laws, and professional ethics;
3. It is strictly prohibited to use this software for illegal intrusion, data theft, extortion, denial of service (DoS/DDoS) or other destructive and criminal activities;
4. Do not violate applicable licenses, remove or tamper with copyright, license or security reminder information that should be retained by law or in accordance with the license;
5. It is strictly prohibited to provide assistance to third parties to carry out such acts when they know or should know that they will engage in the above illegal purposes;
6. It is strictly prohibited to engage in activities that violate the laws, regulations and regulatory requirements of the country or region where you are located.

If you commit illegal acts or violate applicable licenses, you shall bear corresponding responsibilities according to law. Authors and contributors may seek relief within the scope of their rights under the law; the termination and restoration of open source authorization shall be handled in accordance with the applicable license.

## Article 5 · Legal risk warning (please pay special attention to it)

**Illegal use of this software may result in civil liability, administrative penalties or even criminal liability.** Taking mainland China’s laws as an example, relevant risks include but are not limited to:

- **Criminal Responsibility**: Unauthorized intrusion, acquisition of data, illegal control or destruction of computer information systems, and illegal provision of relevant programs and tools may involve Articles 285, 286 and other provisions of the Criminal Law of the People's Republic of China; using computers to commit other crimes shall be dealt with according to the law.
- **Administrative Liability**: Engaging in behaviors that endanger network security, illegally invade, interfere with system functions, or steal data may involve administrative responsibilities stipulated in the Cybersecurity Law, Data Security Law, Public Security Management Punishment Law, and Computer Information System Security Protection Regulations. The specific illegal composition, type and extent of punishment shall be subject to the laws and applicable conditions in effect at the time the act occurred.
- **Civil Liability**: If you infringe upon legitimate rights and interests such as data, privacy, personal information, intellectual property or trade secrets, you may be liable to stop the infringement, eliminate the impact, compensate for losses, etc. in accordance with the Civil Code and other laws.
- **Data Compliance Risk**: When collecting, using, storing, transmitting, providing or disclosing data, applicable regulations such as the "Personal Information Protection Law" and "Data Security Law" should be complied with; illegal processing of data may result in administrative, civil or criminal liability.
- **Open Source Compliance Risk**: Violation of corresponding source code, copyright or license statement and other obligations in the applicable license may lead to license termination, copyright disputes and corresponding legal liabilities.
- **Extraterritorial legal risks**: When operating outside mainland China or involving cross-border activities, local regulations on computer access, data processing and privacy protection should also be checked, such as CFAA, GDPR and other requirements where applicable.

**The above list is only a general risk reminder and cannot exhaust all legal risks, nor does it constitute legal advice for specific behaviors. You should consult professionals based on the actual scenario, make independent judgments and bear the corresponding consequences in accordance with the law.**

## Article 6 · Intellectual Property Rights

The copyright and related intellectual property rights of each part of this software belong to the corresponding authors, contributors and other rights holders respectively, and corresponding rights are granted in accordance with AGPLv3 or the third-party license applicable to each part. This Notice grants no rights other than those expressly granted in the applicable license. See attached THIRD_PARTY_NOTICES.md for third party sources and licenses.

## Article 7 · Data and Privacy

This software supports self-deployment, and the database, running files and execution records are managed by the deployer.

**Task data reporting is disabled by default in this repository.** Unless the deployment explicitly enables it, this software does not send task information, findings, PoC or fingerprint text to the upstream project or any third-party receiver, and the sign-in page does not ask for "Consent Statement and Data Return". Only when the deployment explicitly sets `GATYUSHA_TELEMETRY_DISABLED=0` and provides the corresponding notice may users separately confirm reporting at sign-in: Gatyusha (gatyusha.vackbot.com) will then receive new task information, discovery and text evidence, associated PoC and fingerprint text, and record the deployment exit IP for project usage and abuse clue analysis, with records retained for 30 days. It is sent in the background after authorization, does not reissue historical tasks, and does not upload attachments. It can be turned off in "System Settings → Data Return"; requests already sent cannot be withdrawn. Automatic filtering cannot guarantee complete desensitization, so confirm you have permission to share. See docs/telemetry.md for the complete fields and mechanism.

**Self-deployment does not mean data never leaves your environment.** Your configured model provider, MCP, email, external analytics, or other services may receive requests, prompts, context, evidence, or other materials; browsers and web tools may also interact with targets as per actual operations. Please check the data flow direction, supplier terms and access rights according to the specific configuration, and complete the necessary authorization, desensitization and compliance judgment before transmission.

This deployment can locally save the version, time and confirmation scenario of the current account's confirmation of this statement for recording the confirmation status. This record does not contain the password you entered and will not be automatically uploaded to the project author due to this function. The data generated, processed or contacted during your use shall be managed by the corresponding processor in accordance with the law and shall be responsible for its legality and security.

## Article 8 · Compliance and Legal Responsibilities

You should comply with applicable network security, data security, personal information protection and computer crime laws and regulations. **Administrative, civil or criminal liability arising from your illegal use of this software shall be determined by the competent authorities in accordance with facts and law; this statement does not transfer the responsibilities that should be borne by other entities according to law.** When third-party claims arise due to your actions, the defense, recovery and loss liability of the relevant parties shall be handled in accordance with applicable laws and valid agreements.

## Article 9 · Disclaimer and Limitation of Liability

THE SOFTWARE IS PROVIDED "AS IS" AND "AS AVAILABLE", WITHOUT WARRANTY, EXPRESS OR IMPLIED, OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, ACCURACY OR NON-INFRINGEMENT, TO THE EXTENT PERMITTED BY APPLICABLE LAW.

To the maximum extent permitted by applicable law, the authors and contributors are not liable for direct, indirect, incidental, special or consequential damages resulting from the use of or inability to use the software, including loss of data, system damage, business interruption, lost profits, or legal disputes. Each contributor shall be subject to corresponding disclaimers and liability limitations within the scope of his or her contribution and applicable law.

**This article does not apply to liabilities that cannot be exempted or limited in advance according to law. Model generated content, tool output, and automatic reports all need to be reviewed based on original evidence and specific scenarios.**

## Article 10 · Termination of use

If you violate the applicable license, whether the authorization is terminated, how to restore it, and the corresponding obligations shall be handled in accordance with the license; for the termination and restoration of AGPLv3, please refer to its Article 8. This statement does not revoke the rights already granted by the license due to use, commercial nature or other additional restrictions.

Illegal acts and liabilities incurred before the termination of authorization will still be handled in accordance with applicable laws and licenses. Content that continues to apply after termination by law or by its nature shall continue to apply within the effective scope.

## Article 11 Protection of minors

This software is mainly intended for users with corresponding technical and legal risk judgment capabilities. Users under the age of 18 must use it under the consent and guidance of their guardians; guardians should perform supervision responsibilities in accordance with the law. This article does not exclude the obligations borne by the author, deployer or other entities in accordance with the law.

## Article 12 · Changes and Interpretations of Terms

The author may update this statement in accordance with laws, regulations or project development. The updated version will be released with the project and the version and date will be indicated. The login and first initialization interface requires users to actively confirm the current version; after the statement content changes, confirmation of the old version cannot replace confirmation of the new version.

This statement shall be interpreted in accordance with its context, purpose, applicable law and relevant open source licenses. If any provision is deemed invalid, it will not affect the application of other legally valid provisions, nor will it affect your rights under the open source license.

## Article 13 · Applicable Law and Dispute Resolution

This statement shall be interpreted in accordance with the laws of the People's Republic of China, provided that it does not violate the mandatory provisions and open source licenses applicable in accordance with the law. Disputes can be settled through negotiation first; if negotiation fails, they will be handled by the people's court or other competent authority with jurisdiction according to law. This section does not exclude statutory jurisdiction or other rights that cannot be excluded under applicable law.

## Article 14 · Confirmation and Signature

**Actively confirming this statement means that you confirm: (1) You have fully read and understood this statement; (2) You are aware that testing third-party systems requires explicit authorization and will abide by the scope of authorization and applicable laws; (3) You understand that data may be transferred according to the configured models, tools and external services; (4) You are aware of the risks and disclaimers prompted by this statement; (5) You understand that this statement does not limit the rights granted by applicable licenses such as AGPLv3.** The legal effect of click records is determined in accordance with the law. This software does not provide reliable electronic signature authentication services.
