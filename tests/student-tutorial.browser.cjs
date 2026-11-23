const {chromium}=require('playwright');
const assert=require('node:assert/strict');

// Run against an isolated Vite server; all API responses are synthetic.
(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.TUTORIAL_CHROME?{executablePath:process.env.TUTORIAL_CHROME}:{})});
 try{
  for(const {viewport,noCourse,noLesson} of [{viewport:{width:1440,height:900}},{viewport:{width:390,height:844}},{viewport:{width:390,height:844},noCourse:true},{viewport:{width:390,height:844},noLesson:true}]){
   const context=await browser.newContext({viewport}),page=await context.newPage();let completed=false;
   const course={enabled:true,firstLessonInstruction:'Сообщение для первого урока',items:[{id:'M01-T01-U01',title:'Первый урок',kind:'lesson',moduleId:'M01',topicIds:['M01-T01'],access:noLesson?{available:false,reason:'unpublished'}:{available:true,reason:'available'},progress:null}],modules:[{id:'M01',title:'Модуль'}],topics:[{id:'M01-T01',title:'Тема',moduleId:'M01'}],regulations:[{id:'REG',title:'Регламент'}]};
   await page.route('**/api/**',async route=>{const req=route.request(),path=new URL(req.url()).pathname;let body=[];
    if(path==='/api/runtime')body={storage:'relational'};
    else if(path.endsWith('/auth/me'))body={id:'student',roles:['student']};
    else if(path.endsWith('/profile/student-tutorial-complete')){completed=true;body={completed:true}}
    else if(path.endsWith('/profile'))body={id:'student',username:'student',display_name:'Ученик',avatar_url:null,student_tutorial_completed:completed};
    else if(path==='/api/relational/courses')body=noCourse?[]:[{id:'course1',title:'Тестовый курс',status:'active'}];
    else if(path.endsWith('/course-v3'))body=course;
    else if(path.endsWith('/curriculum'))body={modules:[],topics:[],lessons:[],exams:[]};
    else if(path.endsWith('/learning-summary'))body={gaps:[],materials:[]};
    else if(path.endsWith('/overview-v3'))body={homework:[],gaps:[],reports:[]};
    else if(path.endsWith('/activity'))body={timeZone:'UTC',days:[{day:'2026-11-23',logins:1,lessons:0}]};
    else if(path.endsWith('/graph-v3'))body={enabled:true,modules:[],topics:[],relations:[],skills:[],edges:[],unsupportedRelations:0};
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
   });
   await page.goto('http://127.0.0.1:4178/dashboard');const dialog=page.getByRole('dialog',{name:'Знакомство с платформой'});await dialog.getByRole('heading',{name:'Давайте познакомимся'}).waitFor();await dialog.getByRole('button',{name:'Начать знакомство'}).click();
   for(const title of ['Дашборд','Мои курсы','Карта знаний','Домашние задания','Прогресс','Экзамены','Личный кабинет и уведомления']){await dialog.getByRole('heading',{name:title,exact:true}).waitFor();await dialog.getByRole('button',{name:title==='Личный кабинет и уведомления'?'Открыть первое занятие':'Далее'}).click()}
   if(noCourse){await dialog.getByRole('alert').getByText(/не добавил вас в курс/).waitFor();assert.equal(completed,false);await dialog.getByRole('button',{name:'Позже'}).click();await dialog.waitFor({state:'detached'});await page.reload();await dialog.getByRole('heading',{name:'Давайте познакомимся'}).waitFor();await context.close();console.log('Нет курса: обучение можно отложить');continue}
   if(noLesson){await dialog.getByRole('alert').getByText(/занятие пока не опубликовано/).waitFor();assert.equal(completed,false);await context.close();console.log('Нет опубликованного урока: завершение не записывается');continue}
   await dialog.getByRole('heading',{name:'Первое занятие'}).waitFor();await page.getByRole('heading',{name:/Первый урок/}).waitFor();await page.getByRole('button',{name:'Скачать архив'}).waitFor();await page.getByLabel('Сообщение для первого занятия').waitFor();
   await dialog.getByRole('button',{name:'Завершить'}).click();assert.equal(completed,true);await dialog.waitFor({state:'detached'});await page.reload();await page.getByRole('heading',{name:/Первый урок/}).waitFor({timeout:10000}).catch(()=>{});assert.equal(await dialog.count(),0);
   await context.close();console.log(`Туториал пройден: ${viewport.width}x${viewport.height}`);
  }
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
