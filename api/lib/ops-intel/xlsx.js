'use strict';
const JSZip=require('jszip');
function xml(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');}
function column(n){let s='';while(n){n--;s=String.fromCharCode(65+n%26)+s;n=Math.floor(n/26);}return s;}
function safeText(s){const v=String(s??'');return /^[=+\-@\t\r]/.test(v)?'\''+v:v;}
function sheet(rows){return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.map((row,ri)=>`<row r="${ri+1}">${row.map((v,ci)=>`<c r="${column(ci+1)}${ri+1}" t="inlineStr"><is><t xml:space="preserve">${xml(safeText(v))}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`;}
async function workbook(week,stops,assignments){
  const zip=new JSZip();
  const headers=['Date','Customer','Site','Chemical','Quantity','Unit','Driver(s)','Operator(s)','Notes'];
  const rows=[headers,...stops.map(s=>{
    const a=assignments.filter(x=>x.service_date===s.service_date);
    return [s.service_date,s.customer||'',s.site,s.chemical,String(s.quantity),s.uom,a.filter(x=>x.assignment_kind==='driver').map(x=>x.display_name||x.user_email).join('; '),a.filter(x=>x.assignment_kind==='operator').map(x=>x.display_name||x.user_email).join('; '),s.note||''];
  })];
  zip.file('[Content_Types].xml',`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
  zip.file('_rels/.rels',`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('xl/workbook.xml',`<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Week ${xml(week)}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels',`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file('xl/worksheets/sheet1.xml',sheet(rows));
  return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
}
module.exports={workbook,safeText};
