import React,{useState} from 'react';

type Destination='dashboard'|'courses'|'map'|'homework'|'reports'|'exams'|'profile';
const steps:Array<{tab:Destination;title:string;text:string}>=[
 {tab:'dashboard',title:'Дашборд',text:'Здесь собраны следующий шаг, результаты, пробелы, изученные материалы и активность. Если доступного занятия нет, ментор ещё не открыл его.'},
 {tab:'courses',title:'Мои курсы',text:'Здесь находятся курсы, к которым вас добавил ментор. Нажмите на курс, чтобы открыть его учебный план. При нескольких курсах используйте выбор курса вверху страницы.'},
 {tab:'map',title:'Карта знаний',text:'Карта показывает модули и связи между ними. Нажмите на модуль, чтобы изучить его связи; кнопка входа в модуль откроет его темы.'},
 {tab:'homework',title:'Домашние задания',text:'Здесь собраны задания и их состояние. Раскройте задание, чтобы прочитать условие; обратная связь и проверка учитываются в дальнейшем обучении.'},
 {tab:'reports',title:'Прогресс',text:'В этом разделе отображаются отчёты о занятиях и результаты. Новые результаты появляются после того, как вы загрузите отчёт на платформу.'},
 {tab:'exams',title:'Экзамены',text:'Здесь можно ознакомиться с доступными экзаменами и билетами. Доступ к аттестации определяется учебным планом и правилами курса.'},
 {tab:'profile',title:'Личный кабинет и уведомления',text:'В личном кабинете можно изменить фото и пароль, прочитать сообщения и написать ментору. Колокольчик в верхней панели открывает уведомления; рядом находятся профиль и выход. На телефоне разделы и выход доступны через кнопку меню.'},
];
const button='rounded-lg border border-violet-300/30 px-4 py-2 text-sm text-violet-100 hover:bg-violet-300/10 disabled:opacity-50';
export function StudentTutorial({onNavigate,onOpenFirstLesson,onComplete,onLater}:{onNavigate:(tab:Destination)=>void;onOpenFirstLesson:()=>Promise<{hasFirstPrompt:boolean;available:boolean}>;onComplete:()=>Promise<void>;onLater:()=>void}){
 const [step,setStep]=useState(-1),[busy,setBusy]=useState(false),[error,setError]=useState(''),[lesson,setLesson]=useState<{hasFirstPrompt:boolean;available:boolean}|null>(null);
 const last=steps.length;
 async function advance(){setError('');if(step===last){setBusy(true);try{await onComplete()}catch(e){setError(e instanceof Error?e.message:'Не удалось сохранить завершение обучения.')}finally{setBusy(false)}return}
  const next=step+1;if(next===last){setBusy(true);try{setLesson(await onOpenFirstLesson());setStep(next)}catch(e){setError(e instanceof Error?e.message:'Первое занятие пока недоступно.')}finally{setBusy(false)}return}
  onNavigate(steps[next].tab);setStep(next);
 }
 function back(){setError('');const prev=step-1;if(prev>=0)onNavigate(steps[prev].tab);setStep(prev)}
 return <section role="dialog" aria-label="Знакомство с платформой" className="fixed inset-x-3 bottom-3 z-50 mx-auto max-h-[75vh] max-w-xl overflow-y-auto rounded-2xl border border-violet-300/40 bg-[#191329] p-5 text-slate-100 shadow-2xl sm:inset-x-auto sm:bottom-6 sm:right-6 sm:w-[min(32rem,calc(100vw-3rem))]">
  {step<0?<><p className="text-xs font-semibold uppercase tracking-wider text-violet-300">Rozephyr Learning</p><h2 className="mt-2 text-xl font-semibold">Давайте познакомимся</h2><p className="mt-3 text-sm leading-relaxed text-slate-200">Покажем основные разделы и в конце откроем первое занятие. Вы можете отложить знакомство и вернуться к нему при следующем входе.</p></>:<><p className="text-xs font-semibold text-violet-300">Шаг {step+1} из {steps.length+1}</p><h2 className="mt-2 text-xl font-semibold">{step===last?'Первое занятие':steps[step].title}</h2><p className="mt-3 text-sm leading-relaxed text-slate-200">{step===last?`Слева открыт учебный план, справа — первое занятие. ${lesson?.available?'Скачайте архив':'Когда занятие станет доступно, скачайте архив'}: внутри находятся материалы, регламент и данные для урока. Создайте новый проект в ChatGPT и в его первом чате прикрепите архив. ${lesson?.hasFirstPrompt?'Скопируйте расположенное здесь сообщение для первого занятия и отправьте его вместе с архивом.':'Отправьте архив и следуйте инструкциям ментора.'} После урока вернитесь сюда и загрузите полученный отчёт.`:steps[step].text}</p></>}
  {error&&<p role="alert" className="mt-3 text-sm text-rose-300">{error}</p>}
  <div className="mt-5 flex flex-wrap items-center gap-2"><button type="button" className="rounded-lg bg-violet-300 px-4 py-2 text-sm font-semibold text-[#171022] hover:bg-violet-200 disabled:opacity-50" disabled={busy} onClick={()=>void advance()}>{step<0?'Начать знакомство':step===last?'Завершить':step===last-1?'Открыть первое занятие':'Далее'}</button>{step>=0&&<button type="button" className={button} disabled={busy} onClick={back}>Назад</button>}<button type="button" className={button} disabled={busy} onClick={onLater}>Позже</button></div>
 </section>;
}
