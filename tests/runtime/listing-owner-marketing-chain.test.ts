/**
 * One listing identity, sale and rental, from scoped audience to recorded
 * marketing activity to private owner report. All provider/email calls mocked.
 */
import { NextRequest } from "next/server";
const mockStaff = jest.fn(() => ({ userId: 7n, userType: "agent", role: "BROKER" }));
const mockPortal = jest.fn(() => ({ userId: 67n, userType: "lead" }));
const mockListingUnique = jest.fn();
const mockListingFirst = jest.fn();
const mockLeads = jest.fn();
const mockLeadUnique = jest.fn();
const mockAuditRead = jest.fn();
const mockMarketing = jest.fn();
const mockSaved = jest.fn();
const mockProjection = jest.fn();
const mockSend = jest.fn();
const mockAuditWrite = jest.fn();
const mockPreviousRun = jest.fn();
jest.mock("@/lib/prisma", () => ({
  __esModule:true, default:{
    listing:{ findUnique:(a:unknown)=>mockListingUnique(a), findFirst:(a:unknown)=>mockListingFirst(a) },
    lead:{ findMany:(a:unknown)=>mockLeads(a), findUnique:(a:unknown)=>mockLeadUnique(a) },
    agent:{ findUnique:async()=>({ id:7n, first_name:"Agent",last_name:"Broker",email:"sender@example.test",role:"BROKER" }) },
    savedSearch:{findMany:(a:unknown)=>mockSaved(a)},
    listingSearchProjection:{findFirst:(a:unknown)=>mockProjection(a)},
    marketingActivity:{findMany:(a:unknown)=>mockMarketing(a)},
    auditEvent:{findMany:(a:unknown)=>mockAuditRead(a),create:(a:unknown)=>mockAuditWrite(a)},
    $transaction:async(fn:(tx:unknown)=>Promise<unknown>)=>fn({
      $executeRaw:jest.fn(),auditEvent:{findFirst:mockPreviousRun,create:mockAuditWrite},
    }),
  },
}));
jest.mock("@/lib/auth", () => ({
  __esModule:true, requireAgentOrBroker:async()=>mockStaff(), requireWorkspace:async()=>mockPortal(),
  isAuthError:()=>false,
}));
jest.mock("@/lib/auth/readonly-guard",()=>({assertWriteAllowed:()=>null}));
jest.mock("@/lib/email/sendgrid",()=>({sendEmail:(...a:unknown[])=>mockSend(...a)}));

import { POST as recipients } from "@/app/api/crm/listing-campaigns/recipients/route";
import { GET as ownerMarketing } from "@/app/api/portal/marketing/route";
import { GET as crmReport } from "@/app/api/crm/listings/[id]/seller-report/route";
import { POST as email } from "@/app/api/crm/email/route";
import * as loader from "@/lib/seller-report/load-report";
import { buildSellerReport } from "@/lib/seller-report/build-report";
import { ownerReportPreview } from "@/lib/seller-report/owner-summary";

const jsonReq=(url:string,body:unknown)=>new NextRequest("https://mallan.nyc"+url,{
  method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),
});
const owner={id:67n,agent_id:7n,first_name:"Linked",last_name:"Owner",email:"owner@example.test"};
const buyer={id:33n,agent_id:7n,first_name:"Test",last_name:"Recipient",email:"recipient@example.test"};
const listing=(side:"sale"|"rent")=>({
  id:101n,listing_id:side==="sale"?"SL-TEST":"RL-TEST",listing_type:side,status:"Active",
  agent_id:7n,owner_client_id:67n,mls_id:null,rls_eligible:false,last_synced_from_trestle:null,list_office_mls_id:null,
});
const audit=(id:bigint,key:string,mode:string,action="email:campaign_completed")=>({
  id,entity_id:key,action,created_at:new Date("2026-12-26T19:00:00Z"),
  changes:{campaign_id:"run-"+String(id),mode,sent:2,failed:1,skipped:0,deliverable:3,private_email:"private-recipient@example.test"},
});
beforeEach(()=>{
  jest.clearAllMocks();
  mockStaff.mockReturnValue({userId:7n,userType:"agent",role:"BROKER"});
  mockPortal.mockReturnValue({userId:67n,userType:"lead"});
  mockMarketing.mockResolvedValue([]);
  mockLeadUnique.mockResolvedValue(owner);
  mockLeads.mockImplementation(async (a:{select?:Record<string,boolean>})=>a.select?.last_unsubscribe_at ? [] : [buyer]);
  mockAuditRead.mockImplementation(async (a:{where:{entity_id?:unknown,action:unknown}})=>
    a.where.action==="email_unsubscribed"?[]:[audit(1n,String(a.where.entity_id),"live"),audit(2n,String(a.where.entity_id),"test"),
      audit(3n,String(a.where.entity_id),"dry_run"),audit(4n,String(a.where.entity_id),"live","email:campaign_started")]);
  mockSaved.mockResolvedValue([]);
  mockProjection.mockImplementation(async (a:{where:{AND:[unknown,{listing_id:string}]}})=>({listing_id:a.where.AND[1].listing_id}));
  mockAuditWrite.mockResolvedValue({id:1n});
  mockPreviousRun.mockResolvedValue(null);
  mockSend.mockResolvedValue({success:true,messageId:"mock-provider"});
});
afterEach(()=>jest.restoreAllMocks());

describe.each(["sale","rent"] as const)("canonical %s chain",side=>{
  test("CRM contacts and existing saved search use the listing and current Party eligibility",async()=>{
    const l=listing(side);mockListingUnique.mockResolvedValue(l);
    const res=await recipients(jsonReq("/api/crm/listing-campaigns/recipients",{listing_id:l.listing_id,source:"crm"}));
    expect(res.status).toBe(200);
    expect((await res.json()).recipients).toEqual([{email:buyer.email,name:"Test Recipient",clientId:"33"}]);
    expect(mockLeads.mock.calls[0][0].where.OR[0].roles.hasSome).toEqual(side==="rent"?["renter","tenant"]:["buyer"]);
    expect(mockLeads.mock.calls[0][0].where.consent_captured_at).toEqual({not:null});
    mockSaved.mockResolvedValue([{criteria:{listing_type:side,min_price:1,max_price:1000000},lead:buyer}]);
    const matched=await recipients(jsonReq("/api/crm/listing-campaigns/recipients",{listing_id:l.listing_id,source:"saved_search"}));
    expect(matched.status).toBe(200);
    expect((await matched.json()).recipients[0].clientId).toBe("33");
    expect(mockProjection.mock.calls[0][0].where.AND[1]).toEqual({listing_id:l.listing_id});
  });
  test("CRM and portal share live-only activity; another owner cannot read it",async()=>{
    const l=listing(side);mockListingUnique.mockResolvedValue(l);mockListingFirst.mockResolvedValue(l);
    const crm=await crmReport(new NextRequest("https://mallan.nyc/api/crm/listings/"+l.listing_id+"/seller-report?view=marketing"),{params:Promise.resolve({id:l.listing_id})});
    const crmBody=await crm.json();
    const portalReq=new NextRequest("https://mallan.nyc/api/portal/marketing?listingId="+l.listing_id);
    const portal=await ownerMarketing(portalReq);
    expect(portal.status).toBe(200);
    const portalBody=await portal.json();
    expect(crmBody.activities.map((a:{id:string})=>a.id)).toEqual(portalBody.activities.map((a:{id:string})=>a.id));
    expect(crmBody.activities).toHaveLength(2);
    expect(crmBody.activities.find((a:{submitted?:number})=>a.submitted===2).description).toContain("2 submitted, 1 failed");
    expect(portalBody.activities.find((a:{id:string})=>a.id==="campaign:4").description).toBe("Submission outcome is not yet verified.");
    expect(JSON.stringify(portalBody)).not.toContain("private-recipient@example.test");
    mockPortal.mockReturnValue({userId:999n,userType:"lead"});
    const reads=mockAuditRead.mock.calls.length;
    expect((await ownerMarketing(portalReq)).status).toBe(404);
    expect(mockAuditRead).toHaveBeenCalledTimes(reads);
  });
  test("confirmed partial campaign activity is counted once and shared safely with the owner",async()=>{
    const l=listing(side);mockListingFirst.mockResolvedValue(l);
    const start=audit(4n,l.listing_id,"live","email:campaign_started");
    const latest={...audit(6n,l.listing_id,"live","email:campaign_batch_completed"),
      changes:{...start.changes,campaign_id:"run-4",sent:3,failed:1,skipped:1,deliverable:5}};
    const earlier={...audit(5n,l.listing_id,"live","email:campaign_batch_completed"),
      changes:{...start.changes,campaign_id:"run-4",sent:2,failed:0,skipped:0,deliverable:2}};
    mockAuditRead.mockResolvedValue([latest,earlier,start]);
    const work=await loader.loadListingMarketingWork(l);
    expect(work.activities).toHaveLength(1);
    expect(work.activities[0]).toMatchObject({campaign_state:"outcome_unverified",submitted:3,failed:1,skipped:1});
    const portal=await ownerMarketing(new NextRequest("https://mallan.nyc/api/portal/marketing?listingId="+l.listing_id));
    const data=await portal.json();
    expect(data.activities).toHaveLength(1);
    expect(data.activities[0].description).toContain("3 submitted, 1 failed, 1 skipped in confirmed batches");
    expect(JSON.stringify(data)).not.toContain("private-recipient@example.test");
  });
  test("owner preview uses actual work and only the exact linked owner can receive it",async()=>{
    const l=listing(side);mockListingUnique.mockResolvedValue(l);
    const work=await loader.loadListingMarketingWork(l);
    const now=new Date();
    const report=buildSellerReport({
      listing:{listing_id:l.listing_id,address_display:"123 Example Street #2",status:"Active",
        listing_type:side,property_type:"Condo",borough:"Manhattan",list_price:side==="sale"?765000:4300,days_on_market:4,first_active_date:null},
      views:[],inquiries:[],showings:[],actions:[],similarActives:[],now,
      marketing_work:work.activities,presented_offer_count:1,
    });
    const preview=ownerReportPreview(report,{id:"67",name:"Linked Owner",email:owner.email},"7");
    expect(preview.body).toContain("2 submitted, 1 failed");
    expect(preview.body).toContain("Submission outcome not verified");
    expect(preview.body).not.toContain("private-recipient@example.test");
    expect(preview.body).toContain(side==="sale"?"$765,000":"$4,300/month");
    jest.spyOn(loader,"loadSellerReport").mockResolvedValue(report);
    mockLeads.mockImplementation(async(a:{where?:{id?:{in?:bigint[]}}})=>{
      const ids=a.where?.id?.in||[];
      return ids.includes(67n)?[owner]:[buyer];
    });
    const request={type:"owner_report",listing_id:l.listing_id,client_ids:["67"],report_as_of:preview.as_of,report_review_key:preview.review_key};
    expect((await email(jsonReq("/api/crm/email",{...request,client_ids:["33"]}))).status).toBe(403);
    expect((await email(jsonReq("/api/crm/email",{...request,report_review_key:"stale"}))).status).toBe(409);
    expect(mockSend).not.toHaveBeenCalled();
    const sent=await email(jsonReq("/api/crm/email",request));
    expect(sent.status).toBe(200);
    expect((await sent.json()).delivered).toBe(1);
    expect(mockSend).toHaveBeenCalledWith(owner.email,preview.subject,expect.stringContaining("2 submitted, 1 failed"),expect.anything(),expect.objectContaining({channel:"agent"}));
    expect(mockAuditWrite.mock.calls.some(([a])=>a.data.action==="email:owner_report_started"&&a.data.changes.body===preview.body)).toBe(true);
    mockPreviousRun.mockResolvedValue({id:9n});
    expect((await email(jsonReq("/api/crm/email",request))).status).toBe(409);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
